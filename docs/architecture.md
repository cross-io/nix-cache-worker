# Architecture

Nix Cache Worker is deliberately split into a cheap read plane and an
authenticated management plane. R2 is authoritative for bytes; D1 is an
index and lifecycle control plane. Public object reads never query D1.

## Request paths

```text
Anonymous Nix read (READ_TOKEN empty)
  ├─ R2 Custom Domain + CDN ───────────────> R2
  └─ Worker ──307 presigned URL────────────> R2

Authenticated Nix read (READ_TOKEN set)
  Worker ──auth + 307 presigned URL─────────> R2

CI/Admin write
  Worker ──conditional PUT / D1 batch───────> R2 + D1
```

When `READ_TOKEN` is non-empty, the deployment must not expose an R2 Custom
Domain for the cache: it would bypass Worker authentication. When it is empty,
the Custom Domain is optional and is usually the lowest-cost read entry point.

The Worker validates the cache key and creates a presigned GET/HEAD URL. It
does not call D1 or R2 `HEAD` before redirecting, and it returns
`Cache-Control: no-store` on the redirect. R2 supplies the final status,
ETag, conditional response, range response, and 404. `HEAD + Range` uses a
binding fallback because some Nix clients need exact `Content-Range` metadata
before downloading. Worker Cache is used only for the generated
`/nix-cache-info` response.

## Cache objects

NAR and narinfo keys are immutable after a successful conditional R2 PUT.
They are stored with:

```text
Cache-Control: public, max-age=31536000, immutable
```

The same metadata is used by promoted staging NAR uploads. The R2 Custom Domain
should use a Cache Rule covering `/nix-cache-info`, `/*.narinfo`, and `/nar/*`
with a long edge TTL and cached 404s. `/nix-cache-info` uses a short five-minute
client cache lifetime because deployment variables can change; the edge rule
may still keep it warm. Deletion does not bump a generation or invalidate edge
caches. A CDN, presigned URL, or client may therefore return a stale object
after deletion; this is intentional best-effort behavior.

`/nix-cache-info` is generated from Wrangler variables by the Worker. For an
R2 Custom Domain, deployment writes the same bytes to the `nix-cache-info` R2
object. It is not stored in D1 and is not part of retention or GC. The Worker
Cache key includes the three public cache-info values, so a configuration change
uses a new key without reintroducing a D1 generation lookup.

## Uploads

NAR payloads use the stateful direct-upload flow:

1. `POST /api/uploads` validates the final key, size, and SHA-256, creates an
   `upload_sessions` row, and returns an `uploadId` plus a presigned PUT for
   `_nix_uploads/<uploadId>`.
2. CI uploads the bytes directly to that random staging key with
   `If-None-Match: *`.
3. `POST /api/uploads/<uploadId>/complete` compares the size and the SHA-256 that
   R2 verified for the staging object with the declared ones, checks the final
   key, then conditionally streams the staging bytes to the immutable final NAR
   key and indexes it in D1. The Worker hashes an object only if R2 has no
   checksum for it.
4. Completed, failed, expired, and revoked sessions retain their staging object
   until the session expiry. The next Cron run removes all expired sessions in
   pages of 1,000.

Staging keys are never exposed by cache reads and never appear in `objects`.
A same-content completion retry is idempotent; different final content is an
immutable conflict. A wrong staging digest never creates a final object.
Final-key key reuse is allowed after the R2 object and D1 row have been removed.

NAR `PUT /nar/*` is deliberately rejected with `405 direct_upload_required`.
Narinfo PUT remains a Worker operation because it must parse the referenced NAR
and reserve its row in `narinfo_refs` before any bytes are written.
The bundled `bin/nix-cache-upload` client is the supported publisher.

## D1 lifecycle model

D1 holds `objects`, `narinfo_refs`, package/version membership, retention
policies, jobs, and audit metadata. Liveness is never stored: a
narinfo is live while `artifact_version_members` contains it, and a NAR is live
while `narinfo_refs` points to it.

Registering a version is one D1 batch. It stores the version and replaces its
members only if every narinfo and its NAR are `ready`; otherwise it changes
nothing. A version therefore has no lifecycle state. The same statement stores
the file count and total size of the version, so lists never read members.

Dropping a version is one D1 batch as well. It marks the narinfos that no other version
contains as `deleting`, removes the version, and writes the audit row. The purge
then works through all `deleting` rows in pages of 1,000 keys, the maximum for
one R2 `delete()` call: it deletes the narinfo bytes, then in one batch removes
their references and rows and marks the NARs that lost their last reference, and
finally deletes those NARs. A narinfo therefore always disappears before its
NAR, and an interrupted purge continues with the rows that are left. There is no
tombstone and a key can be reused once its row is gone.

Jobs run one at a time across all invocations, so two purges cannot overlap. An
invocation keeps claiming jobs until none is left. A job whose invocation died
can be claimed again after 15 minutes, which is the maximum duration of a Cron
invocation. Uploads that race with a purge are fenced when they commit: a NAR
needs an unrevoked upload session, and a narinfo needs its reference row.

Versions are identified by `(package_name, version_name)`; names are opaque.
Retention and pinning are used only by GC and never affect HTTP response TTLs.
`src/domain/retention.ts` evaluates all versions against all policies in memory.
GC and the admin API use the same result, so the console always explains what GC
will do. GC also marks unclassified objects, which no version needs, once they
are older than the default retention.
`DEFAULT_RETENTION_DAYS` is a Worker variable rather than a D1 setting.

## Admin and observability

The admin console manages versions, policies, pins, and GC. Deployment values
are changed with Wrangler and redeployed; there is no settings table or
settings API. The home page and the console are rendered by `src/ui`; their
styles and client scripts are `.html` text modules, which Wrangler bundles
without a separate build step.

Worker logs emit safe structured `cache_hit`, `cache_miss`, `r2_get`, `r2_put`,
`bytes_served`, `upload_bytes`, and `auth_failure` events.
Tokens and raw authorization headers are never logged.
