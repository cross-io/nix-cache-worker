# RFC-0028: retention of unclassified objects

- Status: Implemented
- Date: 2026-12-30

## Context

Garbage collection only finds objects through versions. An object that no version
contains is therefore kept forever. Such objects appear when

- CI uploads a closure and fails before it registers the version;
- a version is registered again without some of its previous members;
- a NAR is uploaded and its narinfo is not.

The overview reports them as unclassified, but nothing removes them, and the
management API has no way to delete them.

## Goals and non-goals

Goals:

- reclaim unclassified objects during garbage collection;
- reuse the existing default retention instead of adding a setting.

Non-goals:

- finding R2 objects that have no row in D1;
- changing the retention of versions.

## Design

After it has dropped the expired versions, a garbage collection marks

- every ready narinfo that no version contains, and
- every ready NAR that no narinfo refers to,

if the object was uploaded more than `DEFAULT_RETENTION_DAYS` days ago. The purge
from RFC-0024 then removes them, including NARs that lose their last reference.
Pending narinfos are not affected and keep their NAR alive.

The age is counted from `uploaded_at`, the time when the object was first
indexed. It is not renewed when the same object is uploaded again. The time when
an object left its last version is not stored, so an old object that is removed
from a version by a new declaration is reclaimed by the next garbage collection.

Objects are marked in pages of 1,000, the page size of the purge. Each page is one
transaction together with an `unclassified_expired` audit row that contains the
number of objects, so an interrupted run keeps its progress and its audit
records. NARs that the purge removes together with their last narinfo are not
counted.

## Invariants and security

- An object that a version contains or refers to is never marked. Marking and
  registering are single transactions, so a registration either comes first and
  keeps the object, or fails with `424` and names it.
- Pins apply to versions and therefore also protect their objects.

## Compatibility and migration

There is no schema change. The first garbage collection after the deployment
removes all objects that have been unclassified for longer than the default
retention. Register a version for objects that must stay.

A publish that reuses an old unclassified object can lose it if a garbage
collection runs before the version is registered. The registration then fails
with `424`, and publishing again uploads the object. With
`DEFAULT_RETENTION_DAYS=0`, this applies to every publish that is in progress
during a garbage collection.

## Acceptance tests

- Old unclassified narinfos and NARs are removed; recent ones stay.
- Objects of live and pinned versions stay, however old they are.
- A NAR that is shared with a live or pending narinfo stays.

## Implementation notes

The check scans all rows of `objects` once per garbage collection, and again for
every further page of a large backlog. An index would cost additional writes for
every upload to save a scan every eight hours.
