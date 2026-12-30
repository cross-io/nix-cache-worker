# RFC-0027: console read cost

- Status: Implemented
- Date: 2026-12-30

## Context

The package list runs one query for every version on the page to count its files
and add up their sizes. A page with 1,000 versions of 100 members needs more than
1,000 D1 queries, which is the limit of one invocation on the Workers Free plan,
and reads about 400,000 rows. The overview reads the object table twice and
checks every object against the membership of every narinfo that refers to it.

The Free plan allows 5 million rows read per day, so a few page loads use a
noticeable part of it.

## Goals and non-goals

Goals:

- a constant number of queries for the package list and package details;
- one pass over `objects` for the overview.

Non-goals:

- changing any response of the admin API;
- caching responses.

## Design

`artifact_versions` gets two columns, `file_count` and `total_bytes`. The
registration transaction from RFC-0025 already visits every member to check that
it is ready. It now also groups the members by NAR in the same pass, so a NAR that
several narinfos share is counted once:

```text
for each NAR of the members:
  members, bytes = count(narinfos), sum(narinfo sizes) + nar size
file_count  = sum(members) + number of NARs
total_bytes = sum(bytes)
stored only if sum(members) = number of declared members
```

These values cannot become stale. Object bytes are immutable, a version only
changes its members by registering again, and an object is never removed while a
version contains it.

The package list and the package details use the columns. Only the details of a
single version still read its files.

The overview scans the ready objects once. A narinfo is unclassified when no
version contains it, and a NAR when no version contains a narinfo that refers to
it. Both are index lookups.

## Invariants and security

- `file_count` and `total_bytes` are written in the same statement that accepts
  the members.

## Compatibility and migration

`migrations/0005_version_totals.sql` adds the columns and fills them for existing
versions. API responses do not change.

## Acceptance tests

- The list, the package details, and the version details report the same totals,
  including versions whose narinfos share a NAR.
- Registering again with other members updates the totals.
- The overview counts match for registered, unregistered, and shared objects.
- The migration computes the same totals as a registration.

## Implementation notes
