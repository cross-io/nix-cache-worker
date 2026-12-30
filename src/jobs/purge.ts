import type { Bindings } from "../env";
import { now } from "../storage/db";

/** The maximum number of keys that one R2 delete() call accepts. */
export const OBJECT_PAGE_SIZE = 1000;

/**
 * Deletes every object in state `deleting`, bytes first and index rows second.
 * Narinfos go first so that no readable narinfo points to a missing NAR. The
 * job queue runs one job at a time, so two purges never overlap.
 */
export async function purgeDeletingObjects(env: Bindings): Promise<void> {
  for (let keys = await deletingKeys(env, "narinfo"); keys; keys = await deletingKeys(env, "narinfo")) await purgeNarinfos(env, keys);
  for (let keys = await deletingKeys(env, "nar"); keys; keys = await deletingKeys(env, "nar")) await purgeNars(env, keys);
}

async function deletingKeys(env: Bindings, kind: "narinfo" | "nar"): Promise<string[] | null> {
  const page = await env.DB.prepare("SELECT r2_key FROM objects WHERE state = 'deleting' AND kind = ? ORDER BY r2_key LIMIT ?")
    .bind(kind, OBJECT_PAGE_SIZE).all<{ r2_key: string }>();
  return page.results.length ? page.results.map((row) => row.r2_key) : null;
}

async function purgeNarinfos(env: Bindings, keys: string[]): Promise<void> {
  await env.CACHE_BUCKET.delete(keys);
  const page = JSON.stringify(keys);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE objects SET state = 'deleting'
       WHERE r2_key IN (SELECT nar_key FROM narinfo_refs WHERE narinfo_key IN (SELECT value FROM json_each(?1)))
         AND NOT EXISTS (
           SELECT 1 FROM narinfo_refs r
           WHERE r.nar_key = objects.r2_key AND r.narinfo_key NOT IN (SELECT value FROM json_each(?1))
         )`,
    ).bind(page),
    env.DB.prepare("DELETE FROM narinfo_refs WHERE narinfo_key IN (SELECT value FROM json_each(?))").bind(page),
    deleteRows(env, page),
  ]);
}

async function purgeNars(env: Bindings, keys: string[]): Promise<void> {
  const page = JSON.stringify(keys);
  // An upload that already passed its checks can no longer commit once its
  // session is revoked, so it cannot index bytes that are deleted below.
  await env.DB.prepare(
    `UPDATE upload_sessions SET status = 'revoked', error_code = 'object_deleting', updated_at = ?
     WHERE status = 'issued' AND r2_key IN (SELECT value FROM json_each(?))`,
  ).bind(now(), page).run();
  await env.CACHE_BUCKET.delete(keys);
  await deleteRows(env, page).run();
}

function deleteRows(env: Bindings, page: string): D1PreparedStatement {
  return env.DB.prepare("DELETE FROM objects WHERE state = 'deleting' AND r2_key IN (SELECT value FROM json_each(?))").bind(page);
}
