# RFC-0029: list of unfinished jobs

- Status: Implemented
- Date: 2026-12-30

## Context

A deletion or a garbage collection returns a job ID, and the console polls that
job. The ID is lost when the page is reloaded. An administrator then cannot find
out that a job failed, or why. Since RFC-0024, a deleted version also disappears
from the package list immediately, so nothing in the console points to objects
that could not be deleted.

## Goals and non-goals

Goals:

- list every job that is not completed, with its error;
- name the deleted version, because its row no longer exists.

Non-goals:

- a history of completed jobs; the audit log records what was deleted;
- a new way to retry. `POST /api/admin/gc` already runs all unfinished jobs.

## Design

`GET /api/admin/jobs` requires the admin token and returns the jobs with status
`queued`, `running`, or `failed`, newest first. `limit` and `offset` work as in
`GET /api/admin/packages`: 50 by default and at most 100 items.

```json
{
  "items": [
    {
      "id": "0b7c6f0e-6f0b-4b3e-9f0e-3f1f6f0d2a11",
      "type": "delete_version",
      "status": "failed",
      "interrupted": false,
      "packageName": "hello",
      "versionName": "2.12.1",
      "attempts": 2,
      "lastError": "R2 is unavailable",
      "createdBy": "admin",
      "createdAt": "2026-12-30T08:00:00.000Z",
      "updatedAt": "2026-12-30T16:00:03.120Z"
    }
  ],
  "total": 1,
  "offset": 0,
  "limit": 50
}
```

| Field | Values |
|---|---|
| `type` | `delete_version` or `gc` |
| `status` | `queued`, `running`, or `failed` |
| `interrupted` | `true` if the job is `running` but its invocation ended without a result |
| `packageName`, `versionName` | the deleted version; `null` for `gc` |
| `attempts` | how often the job was started |
| `lastError` | the error of a `failed` job, otherwise `null` |
| `createdBy` | the role that requested the job, or `cron` |

The platform can stop an invocation without giving it a chance to record an
error, for example when it exceeds its CPU time. Such a job stays `running`.
`interrupted` uses the 15 minutes after which RFC-0024 lets another invocation
take the job over, so it is `true` exactly when the job is waiting for that.

The name of the version is stored in `payload_json` when the job is created. The
fields use the camel case of the other lists. `GET /api/admin/jobs/{jobId}` still
returns the stored row.

## Invariants and security

- The list is read-only and shows error messages only to administrators, as the
  existing job endpoint does.

## Compatibility and migration

The endpoint is an addition and needs no schema change. The status index serves
the query, so completed jobs are not read.

## Acceptance tests

- A failed deletion is listed with its version and error; a completed job is not
  listed.
- A running job is reported as interrupted only after 15 minutes.
- Paging returns the total, and a write token is rejected.
