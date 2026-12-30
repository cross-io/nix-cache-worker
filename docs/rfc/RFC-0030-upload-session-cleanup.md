# RFC-0030: set-based upload session cleanup

- Status: Implemented
- Date: 2026-12-30

## Context

Every NAR upload leaves a row in `upload_sessions` and an object below
`_nix_uploads/`, also when it succeeded. The Cron run removes them after the
session has expired, but it handles at most 100 sessions, one by one. With three
runs per day, a cache that receives more than 300 NARs per day accumulates rows
and a second copy of its NARs without limit.

Raising the number is not an option. A session needs up to five D1 queries and one
R2 call, the cleanup runs before garbage collection, and both share the 1,000
queries that an invocation has on the Workers Free plan.

The 100 oldest sessions can also include sessions that have ended but have not
expired. They are skipped, so a run can clean up fewer than 100, or none.

## Goals and non-goals

Goals:

- remove all expired sessions in every Cron run;
- need so few calls that garbage collection is not affected in normal operation.

Non-goals:

- removing the staging object earlier, for example on completion;
- finding staging objects that have no session. One can appear if an upload that
  started before the expiry ends after the cleanup.

## Design

```text
cleanup():
  for each page of up to 1000 sessions with expires_at <= now,
      except issued sessions whose final key is claimed:
    R2.delete(staging keys of the page)
    delete the rows of the page
```

The page size is the documented maximum of one R2 `delete()` call.

A session holds the write claim of its final key while it is being completed.
Leaving such sessions out lets a completion finish that started just before the
expiry, as before. Every other issued session that has expired is removed
directly. Marking it as `expired` first had no effect, because a completion
checks `expires_at` itself.

The bytes are deleted before the rows. If a run fails in between, the rows remain
and the next run deletes the same keys again. A failure is logged as
`direct_upload_cleanup_error` and does not stop the jobs of the Cron run.

## Invariants and security

- A staging object is only deleted after the URL that can write it has expired.
- A completion that claims its key while the cleanup is removing the session fails
  and leaves no object at the final key. The client uploads the NAR again.

## Compatibility and migration

`migrations/0006_upload_session_cleanup.sql` drops `idx_upload_sessions_expiry`.
The cleanup reads sessions of any status and almost all of them have expired, so
it scans the table instead. The API does not change.

The first runs after the deployment remove the backlog that the previous
implementation left. An extreme backlog takes several runs on the Workers Free
plan: deleting it is limited by 100,000 written rows per day, and one run by
1,000 D1 queries, which is about 500,000 sessions. Every finished page is kept,
so the next run continues, but garbage collection may have to wait until the
backlog is gone.

This does not happen in normal operation. An upload writes at least 7 rows, so
the same quota allows fewer than 15,000 uploads per day, which is about 5 pages
per run. The cleanup therefore has no limit of its own. It runs before garbage
collection, so that it is not skipped when the platform stops a long collection.

## Acceptance tests

- Expired sessions of every status are removed with their staging objects, and
  current ones stay.
- An expired session that is being completed is left to the next run.
- More sessions than one page are removed in one run.
- After an R2 failure the rows remain, garbage collection still runs, and the
  next run removes them.

## Implementation notes

| Expired sessions | Before | After |
|---|---|---|
| 300 | 101 D1 queries, 100 R2 calls, 200 left | 3 D1 queries, 1 R2 call, 0 left |
| 5,000 | 101 D1 queries, 100 R2 calls, 4,900 left | 11 D1 queries, 5 R2 calls, 0 left |

The sessions that the previous implementation processed here were all completed.
An abandoned one needs five queries instead of one. Without the index, creating and completing a session writes 5 rows instead of 7.
