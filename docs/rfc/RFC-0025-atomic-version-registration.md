# RFC-0025: atomic version registration

- Status: Implemented
- Date: 2026-12-30

## Context

Registering a version is a multi-step protocol. It locks the version in state
`registering`, copies the members into `artifact_version_pending_members` in
batches of 50, counts them, and replaces the live membership in a final batch.
That batch reports an incomplete member set by deliberately violating a
`NOT NULL` constraint.

If the Worker stops between two steps, the version stays in `registering`.
Garbage collection ignores it, and it cannot be pinned or edited until CI
registers it again. The protocol also reads every member at least three times
and writes every member twice.

RFC-0024 made a version disappear in one transaction. If a version also appears
in one transaction, no intermediate state is left to track.

## Goals and non-goals

Goals:

- a registration takes effect completely or not at all;
- a rejected registration leaves the previous declaration untouched;
- no query per member.

Non-goals:

- changing the request or response format, or the 10,000 member limit;
- changing how re-registration renews `registered_at` (RFC-0012).

## Design

All members are passed as one JSON array parameter. One D1 batch does the work:

```text
register(package, version, tags, retention, members):
  token = random
  insert package          unless it exists
  upsert version          only if every member is ready
                          sets registration_token = token
  delete old members      only if the version holds token
  insert new members      only if the version holds token
```

A member is ready when its narinfo is `ready` and its reference points to a
`ready` NAR. `registration_token` marks the version row that this batch wrote,
so the membership statements do nothing after a failed readiness check. It is no
longer a lock.

The upsert returns the stored version ID. If it is the ID that this request
generated, the version was created and the response is `201`; otherwise it is
`200`. If nothing is returned, a second query looks for the first member that is
not ready. The response is `424 missing_narinfo` with that key, or
`409 version_registration_failed` if all members became ready in the meantime
and the client should retry.

A rejected registration can leave a package row without versions. That is not
visible in the API, which lists versions, and it already happens when the last
version of a package is deleted.

`artifact_version_pending_members` and the `state` column are removed.

## Invariants and security

- Every member of a stored version was `ready` in the transaction that stored
  it, and RFC-0024 only removes objects that no version contains.
- Two concurrent registrations of one version are serialized. The later one
  wins completely; members are never mixed.
- The pin of an existing version is kept.

## Compatibility and migration

`migrations/0003_atomic_registration.sql` deletes versions that never finished
registering, then drops the pending table and the `state` column.

- Version objects in API responses keep `"state": "active"`.
- `409 version_registration_superseded` and `409 version_deleting` no longer
  occur. A management request for a version that was deleted in the meantime
  returns `404` instead of `409`.

## Acceptance tests

- New, repeated, and changed declarations, including duplicate keys.
- A missing or still pending narinfo is named in a `424`, and the previous
  declaration is unchanged.
- Concurrent registrations of one version leave exactly one complete member set.
- A declaration with more members than one query can bind as parameters.

## Implementation notes

The readiness check joins the JSON array with `CROSS JOIN`, which fixes the join
order in SQLite. Without it, the planner may scan `objects` instead of looking
up each member.
