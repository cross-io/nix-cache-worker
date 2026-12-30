# RFC-0026: shared retention evaluation

- Status: Implemented
- Date: 2026-12-30

## Context

The question "is this version protected, over capacity, or expired" is answered
by three implementations:

- garbage collection copies every version and every policy match into
  `gc_scan_versions` and `gc_policy_matches`, then ranks them with SQL window
  functions over several job steps;
- the admin API pages through all versions twice, once for keep-latest and once
  for capacity, and ranks them in JavaScript;
- a third version exists only for the unit tests.

The console can therefore explain a version differently from what garbage
collection does. The scan is also expensive: 1,000 versions need 12 job steps
and about 2,700 D1 queries, and all of it is written to D1 first. Policy JSON is
parsed again for every version, which matters with the 10 ms CPU limit of the
Workers Free plan.

## Goals and non-goals

Goals:

- one evaluation, used by garbage collection and by the console;
- no scan state in D1;
- parse each policy and each tag set once.

Non-goals:

- changing any retention rule or the policy API.

## Design

`src/domain/retention.ts` contains a pure function:

```text
evaluate(versions sorted newest first, policies, default_days):
  position = {}
  for version in versions:
    for policy matching version:
      days = max(days, policy.duration_days)
      if policy limits groups:
        p = ++position[policy, group of version]
        protected |= p <= policy.last_n
        exceeded  |= p >  policy.capacity_versions
    result[version] = (version.retention_days or days or default_days,
                       protected, exceeded)

expired(version) =
  not pinned and not protected and (exceeded or age >= retention days)
```

"Newest first" is `registered_at` descending, then `version_id` descending, as
before. Because the input is sorted, the position in a group is a counter and no
ranking is needed.

`loadRetention()` reads all versions and policies with two queries and runs the
evaluation. The admin API uses the result to describe versions. Garbage
collection uses it to drop expired versions one by one with the guarded
transaction from RFC-0024, then purges.

A garbage collection is no longer split into steps. If it is interrupted, the
next run evaluates again. Dropping a version never changes the position of a
newer one, so the remaining decisions are the same.

## Invariants and security

- The console shows `protectedByKeepLatest`, `capacityExceeded`, and the
  retention time from the same result that garbage collection acts on.
- A version that changed after the evaluation is skipped, not deleted.

## Compatibility and migration

`migrations/0004_shared_retention_evaluation.sql` drops both scan tables. A
garbage collection now uses the policies that exist when it runs, instead of a
snapshot that could be hours old. API responses do not change.

Evaluating needs memory and CPU proportional to the number of versions. See the
measurements below.

## Acceptance tests

- The garbage collection tests that were written against the previous
  implementation pass unchanged.
- The evaluation agrees with the previous policy functions on random input.
- The console reports a version as over capacity or protected exactly when
  garbage collection treats it that way.

## Implementation notes

54,132 randomly generated versions with 0 to 5 policies were evaluated by the
previous policy functions and by the new function without a difference.

With five policies, the evaluation takes about 0.6 ms for 1,000 versions and
7 ms for 10,000 versions, plus 0.5 ms and 4 ms to parse the rows. A cache with
around 10,000 versions therefore reaches the 10 ms CPU limit of the Workers Free
plan; the previous implementation reached it with fewer than 2,000.

CPU time is the first limit that a growing cache reaches. A row takes a few
hundred bytes with typical tags, so 10,000 versions need a few megabytes of the
128 MB that a Worker has.
