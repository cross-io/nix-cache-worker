import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { AppError } from "../domain/errors";
import { parseNarInfo } from "../domain/narinfo";
import { kindForKey, normalizeKeyFromUrl } from "../domain/keys";
import { requireRole } from "../middleware/auth";
import { now, upsertObject } from "../storage/db";
import { putImmutableObject } from "../storage/r2";

export const narinfoRoutes = new Hono<AppEnv>();

const RESERVATION_GRACE_MS = 15 * 60_000;

/**
 * Reserves the narinfo key and its NAR reference before any bytes are written.
 * Repeating a pending reservation renews its lease, so the cleanup below cannot
 * reclaim it during a retry.
 */
async function reserveNarinfoReference(env: AppEnv["Bindings"], key: string, narKey: string, storePath: string): Promise<void> {
  const timestamp = now();
  const [, , reserved] = await env.DB.batch<{ state: string; nar_key: string | null }>([
    env.DB.prepare(
      `INSERT INTO objects (r2_key, kind, etag, sha256, size, uploaded_at, state)
       SELECT ?1, 'narinfo', '', NULL, 0, ?3, 'pending'
       WHERE EXISTS (SELECT 1 FROM objects WHERE r2_key = ?2 AND kind = 'nar' AND state = 'ready')
       ON CONFLICT(r2_key) DO UPDATE SET uploaded_at = excluded.uploaded_at
       WHERE objects.state = 'pending'
         AND EXISTS (SELECT 1 FROM narinfo_refs WHERE narinfo_key = ?1 AND nar_key = ?2)`,
    ).bind(key, narKey, timestamp),
    env.DB.prepare(
      `INSERT INTO narinfo_refs (narinfo_key, nar_key, store_path, created_at)
       SELECT ?1, ?2, ?3, ?4
       WHERE EXISTS (SELECT 1 FROM objects WHERE r2_key = ?2 AND kind = 'nar' AND state = 'ready')
         AND EXISTS (SELECT 1 FROM objects WHERE r2_key = ?1 AND kind = 'narinfo' AND state IN ('pending', 'ready'))
       ON CONFLICT(narinfo_key) DO NOTHING`,
    ).bind(key, narKey, storePath, timestamp),
    env.DB.prepare(
      "SELECT o.state, r.nar_key FROM objects o LEFT JOIN narinfo_refs r ON r.narinfo_key = o.r2_key WHERE o.r2_key = ?",
    ).bind(key),
  ]);
  const reservation = reserved.results[0];
  if (reservation?.state === "deleting") throw new AppError("object_deleting", "The object is currently being deleted", 409);
  if (reservation?.nar_key !== narKey) {
    throw new AppError("missing_nar_dependency", "The narinfo references a missing or deleting NAR", 424, { narKey });
  }
}

/**
 * A failed PUT deliberately leaves its short-lived reservation in place. That
 * makes a competing request safe: no request can remove the NAR reference
 * while another worker may already have written the final narinfo bytes. Cron
 * makes reservations eligible for reclamation after the maximum job-staleness
 * window. The next scheduled maintenance run performs the bounded cleanup.
 */
export async function cleanupExpiredNarinfoReservations(env: AppEnv["Bindings"]): Promise<void> {
  const cutoff = new Date(Date.now() - RESERVATION_GRACE_MS).toISOString();
  const pending = await env.DB.prepare(
    `SELECT ni.r2_key AS narinfo_key, r.nar_key
     FROM objects ni JOIN narinfo_refs r ON r.narinfo_key = ni.r2_key
     WHERE ni.kind = 'narinfo' AND ni.state = 'pending' AND ni.uploaded_at < ?
     ORDER BY ni.uploaded_at LIMIT 100`,
  ).bind(cutoff).all<{ narinfo_key: string; nar_key: string }>();
  for (const reservation of pending.results) {
    const object = await env.CACHE_BUCKET.head(reservation.narinfo_key);
    if (object) {
      const body = await env.CACHE_BUCKET.get(reservation.narinfo_key);
      let parsedNarKey: string | null = null;
      if (body?.body) {
        try {
          parsedNarKey = parseNarInfo(await new Response(body.body).text()).narKey;
        } catch {
          parsedNarKey = null;
        }
      }
      const referencedNar = parsedNarKey === reservation.nar_key
        ? await env.DB.prepare("SELECT r2_key FROM objects WHERE r2_key = ? AND kind = 'nar' AND state = 'ready'").bind(parsedNarKey).first()
        : null;
      if (referencedNar) {
        // A terminated worker may have stored R2 bytes before it could finish
        // D1 indexing. Publish only bytes that prove they use the reservation's
        // still-ready NAR; unknown final-key bytes remain unindexed.
        await upsertObject(env, {
          key: reservation.narinfo_key,
          kind: "narinfo",
          etag: object.httpEtag,
          sha256: null,
          size: object.size,
          state: "ready",
        });
        continue;
      }
    }
    await discardExpiredNarinfoReservation(env, reservation, cutoff);
  }
}

async function discardExpiredNarinfoReservation(
  env: AppEnv["Bindings"],
  reservation: { narinfo_key: string; nar_key: string },
  cutoff: string,
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM narinfo_refs WHERE narinfo_key = ? AND nar_key = ?
       AND EXISTS (SELECT 1 FROM objects WHERE r2_key = ? AND state = 'pending' AND uploaded_at < ?)`,
    ).bind(reservation.narinfo_key, reservation.nar_key, reservation.narinfo_key, cutoff),
    env.DB.prepare(
      "DELETE FROM objects WHERE r2_key = ? AND state = 'pending' AND uploaded_at < ? AND NOT EXISTS (SELECT 1 FROM narinfo_refs WHERE narinfo_key = ?)",
    ).bind(reservation.narinfo_key, cutoff, reservation.narinfo_key),
  ]);
}

export async function handleNarinfoPut(c: Context<AppEnv>): Promise<Response> {
  const key = normalizeKeyFromUrl(new URL(c.req.url));
  if (kindForKey(key) !== "narinfo") throw new AppError("invalid_path", "The narinfo route only accepts .narinfo objects", 404);
  const body = await c.req.text();
  const parsed = parseNarInfo(body);
  const reserve = async (): Promise<void> => {
    await reserveNarinfoReference(c.env, key, parsed.narKey, parsed.storePath);
    if (!await c.env.CACHE_BUCKET.head(parsed.narKey)) {
      throw new AppError("missing_nar_dependency", "The narinfo references a missing NAR", 424, { narKey: parsed.narKey });
    }
  };
  const request = new Request(c.req.url, { method: "PUT", headers: c.req.raw.headers, body });
  const result = await putImmutableObject(c.env, key, "narinfo", request, { reserve });
  return new Response(null, { status: result.duplicate ? 204 : 201, headers: { ETag: result.object.httpEtag } });
}

narinfoRoutes.put("/*", requireRole("write"), handleNarinfoPut);
