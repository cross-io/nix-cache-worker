# RFC-0024: set-based version deletion

- Status: Implemented
- Date: 2026-12-30

## Context

Deleting a version walks its members one by one. Each object costs five D1
queries and one R2 call, so a version with 100 members needs about 800 to 1,200
queries, and a version with 2,000 members needs more than 24,000. The Workers
Free plan allows 1,000 D1 queries per invocation. The main statement also
updates every indexed NAR in the database, because its counter maintenance is
not restricted to the version being deleted.

The per-object walk has correctness problems as well:

- NARs are removed before the narinfos that point to them, so an interruption
  leaves readable metadata for a missing payload.
- A version stuck in `registering` cannot be deleted at all.
- Deleted versions stay as rows, and registering the same name again silently
  restores the old pin.
- `narinfo_ref_count` and `version_member_count` repeat information that is
  already in `narinfo_refs` and `artifact_version_members`, and every writer has
  to keep them in step.
- One scheduled run processes at most a few queued deletions, so a garbage
  collection that expires many versions finishes over several days.

## Goals and non-goals

Goals:

- delete a version in one D1 transaction, regardless of its member count;
- reclaim objects in pages whose size is the R2 bulk-delete maximum;
- never leave a readable narinfo whose NAR was already removed by a deletion;
- derive liveness from the relation tables only;
- let one invocation finish all pending work, and let the next one resume
  exactly where an interrupted one stopped.

Non-goals:

- changing which versions garbage collection selects;
- cleaning the upload staging area;
- changing the public cache read path.

## Design

### Dropping a version

One D1 batch performs the whole logical deletion:

```text
drop(version, actor, reason, evaluated_at = null):
  target = version if evaluated_at is null
           or (version is not pinned and version.updated_at = evaluated_at)
  mark deleting: narinfos of target that no other version contains
  delete target                      # memberships cascade
  if a row was deleted: insert audit row
  if requested by an administrator:  insert delete_version job
```

Garbage collection passes the `updated_at` value it evaluated, so a version that
was pinned or registered again in the meantime is left alone. An administrator
request has no such condition and therefore also removes pinned versions and
versions stuck in `registering`.

The version row is removed instead of being kept in a `deleted` state. The audit
log is the record of deletions.

### Purging objects

```text
purge():
  for each page of up to 1000 narinfos in state deleting:
    R2.delete(page)
    in one batch:
      mark deleting: NARs whose only references come from this page
      delete the references of this page
      delete the object rows of this page
  for each page of up to 1000 NARs in state deleting:
    revoke issued upload sessions for this page
    R2.delete(page)
    delete the object rows of this page
```

1,000 is the documented maximum number of keys for one R2 `delete()` call, not a
tuning parameter. A NAR stays `ready` until its last narinfo is physically gone,
so a narinfo published while a deletion is running can still reuse the payload.

### Running jobs one at a time

The purge works on all `deleting` rows rather than on a per-job list, so two
concurrent purges would have to be fenced against each other. Jobs are therefore
serialized: a job can only be claimed when no other job is running.

```text
claim():
  pick the oldest unfinished job that was never started,
    or else the one whose last attempt was the longest ago
  only if no job has been running for less than 15 minutes
run_jobs():
  while claim() returns a job that then succeeds: continue
```

15 minutes is the existing staleness window. It is also the maximum duration of
a Cron invocation. Requests run jobs only in `waitUntil()`, which the platform
cancels 30 seconds after the response. A claim can therefore only be taken over
after its owner is gone, and no heartbeat is required. A request that finds a
running job does nothing: the running invocation claims the new job before it
stops.

A failed job ends the loop and is retried by the next invocation. Because new
jobs come first and retries take turns, a job that fails every time, or that the
platform stops every time, does not block the others. There is no limit on the
number of jobs per invocation. If the platform stops an invocation, finished
transactions are kept and the remaining `deleting` rows are picked up again.

There is at most one unfinished garbage collection. Requesting another one
returns it, and queues it again if it has failed. This clears the old error, so a
client that polls the job does not take it for the result of the new request.

### Writers

The purge does not take per-object write claims. Writers are fenced when they
commit to D1 instead:

- NAR completion only commits while its session is `issued`, and the purge
  revokes sessions before it deletes bytes.
- A narinfo is only indexed while its row in `narinfo_refs` exists. The purge
  deletes that row together with the object row. A writer that loses this race
  removes the bytes it wrote and returns `409 object_deleting`.

Reserving a narinfo becomes one batch without counters. It inserts or renews the
pending row, inserts the reference if the NAR is ready, and reads back the
result. The writer reserves after it has taken the write claim for the key, so
the reference it finds at commit time cannot come from a later request.

## Invariants and security

- An object is only marked `deleting` when no remaining version or narinfo needs
  it, in the same transaction that removes the last reason to keep it.
- A `deleting` row never becomes `ready` again.
- Narinfo bytes are deleted before the bytes of the NAR they reference.
- Pinned versions are protected from garbage collection only.
- Every deletion writes its audit row in the same transaction.

## Compatibility and migration

`migrations/0002_set_based_deletion.sql` drops both counters, their index,
`job_object_items`, and three indexes that no query needs, and adds partial
indexes for `pending` and `deleting` objects. Unfinished jobs and versions in
state `deleting` or `deleted` are removed. Objects that an unfinished job had not
reached yet become unclassified.

API changes:

- `DELETE /api/admin/packages/{p}/versions/{v}` still returns `202` with a job
  ID, but the version is gone from the management API immediately. Repeating the
  request returns `404` instead of the same job.
- Registering a deleted name again creates a new version: `201`, unpinned.
- Uploading a narinfo whose key is being deleted returns `409 object_deleting`
  instead of `424`.
- `GET /api/admin/jobs/{id}` is unchanged. `cursor` is always `0`.
- The audit log contains one `version_deleted` row per deletion. The separate
  `version_delete_requested` row is no longer written.

## Acceptance tests

- Deleting versions that share narinfos or NARs keeps everything a remaining
  version or narinfo needs.
- An R2 failure leaves a retryable job, and NARs are untouched while their
  narinfos still exist.
- A job left `running` by a dead invocation is resumed after 15 minutes, and
  blocks other jobs until then.
- One scheduled run drains many pending deletions.
- A version that is pinned or registered again after it was evaluated survives.
- Pinned and `registering` versions can be deleted by an administrator.
- A narinfo upload that loses the race against a deletion is not indexed.

## Implementation notes

Workers Free limits were checked against this design: a deletion uses one batch
plus two or three queries for every 1,000 objects. The daily limit on written
rows is the tightest one, which is why the purge does not write a claim for
every object.

While testing the upload race, `putImmutableObject` turned out to release its
write claim before the comparison with an existing object had finished, because
it returned that promise without awaiting it. The claim now covers the
comparison as well.
