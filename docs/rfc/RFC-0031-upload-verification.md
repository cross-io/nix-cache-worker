# RFC-0031: verify uploads without hashing them in JavaScript

- Status: Implemented
- Date: 2026-12-30

## Context

Completing a direct upload compares the SHA-256 of the staging object with the
declared one. For objects below 100 MiB, the Worker reads the object and hashes
it in JavaScript, which takes about 11 ms of CPU time per MiB. The Workers Free
plan allows 10 ms per request, so a NAR of about 1 MiB can already exceed it. The
object is then read a second time to copy it to its final key.

A repeated completion reads and hashes the whole final object again. So does the
repair of an object that has no index row.

R2 has already done this work. The presigned request signs the header
`x-amz-checksum-sha256` with the declared digest. R2 checks the received bytes
against it and stores it. The Worker already relies on the stored value for
objects of 100 MiB and more.

## Goals and non-goals

Goals:

- complete an upload without CPU time that grows with its size;
- keep the comparison with the declared digest for every upload.

Non-goals:

- changing the upload protocol or the client;
- changing how objects are copied to the final key.

## Design

```text
sha256(object):
  return the checksum stored by R2, if there is one
  otherwise hash the object with the native crypto.DigestStream

complete(session):
  if the session is completed:
    require that the final object still has the ETag stored in the session
  require staging.size = declared size and sha256(staging) = declared digest
  copy staging to the final key; below 100 MiB, pass the digest to put()
```

`sha256()` is also used to compare or repair an object that already exists at the
final key.

R2 verifies the bytes again when it receives the digest with `put()`, and stores
it with the final object. A later repair therefore does not have to read it.

The ETag identifies the content of an object, and the digest of that content was
verified before the ETag was stored. Comparing the ETag thus replaces the second
hash of a repeated completion.

### Alternatives

- Only replacing the JavaScript hash with `DigestStream`: about 0.35 ms per MiB,
  so a NAR of about 30 MiB still exceeds the Free plan, and it needs the
  additional read. It is used where R2 has no checksum.
- Only passing the digest to `put()` and not checking before: a mismatch could
  not be told apart reliably from other R2 errors.

## Invariants and security

- An object is only copied to the final key after its digest was compared with
  the declared one. The compared value is computed by R2 or by the Worker, never
  taken from the client: R2 rejects content that does not match the signed header.
- Final objects are still written conditionally and never replaced.

## Compatibility and migration

The API does not change, with one exception. A repeated completion returns
`503 upload_object_missing` if the final object has no index row. It used to
create the row, but a completed session always has one unless the object was
deleted, so this could only index an object while it was being removed.

A write claim is no longer renewed while an object is hashed, because reading the
largest possible object takes much less than the 15 minutes that a claim lasts.

`tsconfig.json` no longer includes the browser types, which hide the types of the
Workers `crypto` object.

## Acceptance tests

- An upload with a stored checksum is completed with one read, the copy, and a
  repeated completion needs no read.
- Content that differs from the declared digest is rejected, with and without a
  stored checksum.
- An interrupted promotion is repaired without reading the object.
- A repeated completion fails if the final object was replaced or removed.
- An object with neither an index row nor a checksum is hashed.

## Implementation notes

Cloudflare announced SHA-256 checksums for the S3 `PutObject` operation on
2023-06-16. The tests use a local emulation of that operation. Whether R2 reports
the stored checksum for objects of every size has to be confirmed with the
integration test against a real bucket: the `r2_get` log events with
`"digest": true` show every object that the Worker still had to hash.
