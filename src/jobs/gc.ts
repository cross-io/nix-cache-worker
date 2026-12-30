import { DAY_MS, isExpired } from "../domain/retention";
import type { Bindings } from "../env";
import { now } from "../storage/db";
import { OBJECT_PAGE_SIZE } from "../storage/r2";
import { defaultRetentionDays, loadRetention } from "../storage/retention";
import { expireVersion } from "./deletion";

/**
 * Drops every expired version, oldest first. That never changes the position of
 * a remaining version in its group, so an interrupted run can start over.
 */
export async function dropExpiredVersions(env: Bindings): Promise<void> {
  const currentTime = Date.now();
  const expired = (await loadRetention(env)).filter((evaluated) => isExpired(evaluated, currentTime));
  for (const { version } of expired.reverse()) await expireVersion(env, version);
}

/** Marks objects that no version needs once they are older than the default retention. */
export async function markUnclassifiedObjects(env: Bindings): Promise<void> {
  // A retention that reaches back further than a Date can keeps every object.
  const uploadedBefore = new Date(Math.max(0, Date.now() - defaultRetentionDays(env) * DAY_MS)).toISOString();
  while (await markUnclassifiedPage(env, uploadedBefore) === OBJECT_PAGE_SIZE);
}

/** Commits one page with its audit row and returns the number of marked objects. */
async function markUnclassifiedPage(env: Bindings, uploadedBefore: string): Promise<number> {
  const [marked] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE objects SET state = 'deleting' WHERE r2_key IN (
         SELECT r2_key FROM objects o
         WHERE state = 'ready' AND uploaded_at < ? AND CASE kind
           WHEN 'narinfo' THEN NOT EXISTS (SELECT 1 FROM artifact_version_members m WHERE m.narinfo_key = o.r2_key)
           WHEN 'nar' THEN NOT EXISTS (SELECT 1 FROM narinfo_refs r WHERE r.nar_key = o.r2_key)
         END
         LIMIT ?
       )`,
    ).bind(uploadedBefore, OBJECT_PAGE_SIZE),
    env.DB.prepare(
      `INSERT INTO audit_log (action, actor, details_json, created_at)
       SELECT 'unclassified_expired', 'gc', json_object('objects', changes()), ? WHERE changes() > 0`,
    ).bind(now()),
  ]);
  return marked.meta.changes;
}
