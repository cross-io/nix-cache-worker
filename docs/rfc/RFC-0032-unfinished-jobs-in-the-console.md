# RFC-0032: unfinished jobs in the console

- Status: Implemented
- Date: 2026-12-30

## Context

The console follows a deletion or a GC run only until the page is reloaded.
After that, an administrator cannot see that a job is still running, or that it
failed and why. RFC-0029 adds `GET /api/admin/jobs`, which lists these jobs.

Three other backend changes affect what the console shows. A deleted version
leaves the package list at once (RFC-0024), the `registering` state is gone
(RFC-0025), and a rule name that is already taken is reported as
`policy_name_conflict` instead of a generic `500`.

## Goals and non-goals

Goals:

- show running and failed jobs, with the reason of a failure, after a reload and
  from every view;
- explain a taken rule name where the rule is edited;
- describe deletion as it works now: the version is gone, and a job removes its
  files.

Non-goals:

- a history of finished jobs, or retrying one job alone. The API has neither.

## Design

### Jobs view

`Jobs` is the fourth view, at `#jobs`. Its tab shows the number of unfinished
jobs, or how many of them failed, such as `1 failed`. The words, not only the
color, tell the two apart. The tab stays when the list is empty, so that the
navigation does not move.

Each job shows what it does, whether it was requested or scheduled and when, and
its state. Once it has started, it also shows the number of attempts and the
last update. A failed job shows its error. An `interrupted` job is shown as
failed, with the explanation that the server stopped it, because nothing works
on it until another run takes it over. The view says that `Run GC` and every
scheduled GC try failed jobs again.

The list is loaded with every refresh. The console fetches all pages, so that the
tab also counts failures among older jobs. Jobs that start or finish in between
shift the pages. If the total changes, a job may be missing, so the console
starts over. If it stays the same, as many jobs started as finished, so later
jobs can only have moved back, and the console drops the duplicates.

### Deletion and GC

A confirmed deletion marks the version as deleted, and the refresh removes it.
The console then follows the job as before. If the files cannot be removed, or
the job takes longer than the console waits, the status bar says that the
version is deleted, and the job remains in the list. Starting GC refreshes the
list, and so does its end, whether it succeeded or not.

### Taken rule names

The console translates `policy_name_conflict` into its own words and shows it in
the rule editor. The form keeps its content.

## Invariants and security

- Job errors and version names are inserted as text, like all API values.

## Compatibility and migration

The console needs the API of RFC-0024, RFC-0025, and RFC-0029. The Worker serves
both, so they are deployed together.

## Acceptance tests

- After a reload, a running and a failed job are listed, and the tab shows the
  failure from every view.
- An interrupted job is shown as failed, with an explanation.
- A deletion whose files cannot be removed reports that, and its job is listed.
- A taken rule name is explained in the editor, which keeps its content.
- Long names and errors wrap at phone widths.

## Implementation notes

Implemented in `src/ui/admin/jobs.html`. The view was developed and checked in
Chrome against responses in the format of RFC-0029. It has not yet been tested
against the implementation of that RFC.
