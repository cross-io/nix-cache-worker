import type { Bindings } from "../env";
import { auditStatement } from "../observability";
import type { VersionRow } from "../storage/db";
import { insertJobStatement } from "./jobs";

/** Deletes a version for an administrator and returns the job that reclaims its objects. */
export async function deleteVersion(env: Bindings, version: VersionRow, actor: string, reason: string): Promise<string | null> {
  const jobId = crypto.randomUUID();
  const results = await env.DB.batch([
    ...dropVersionStatements(env, version, null),
    auditDeletion(env, version, actor, { reason, jobId }),
    insertJobStatement(env, {
      id: jobId, type: "delete_version", actor, targetVersionId: version.version_id,
      payload: { reason, packageName: version.package_name, versionName: version.version_name },
    }),
  ]);
  return results.at(-1)?.meta.changes === 1 ? jobId : null;
}

/** Deletes an expired version unless it was pinned or changed since `version` was read. */
export async function expireVersion(env: Bindings, version: VersionRow): Promise<void> {
  await env.DB.batch([
    ...dropVersionStatements(env, version, version.updated_at),
    auditDeletion(env, version, "gc", { reason: "retention" }),
  ]);
}

/**
 * Marks the narinfos that only this version contains and removes the version.
 * Memberships cascade. The purge follows from narinfos to unreferenced NARs.
 */
function dropVersionStatements(env: Bindings, version: VersionRow, evaluatedAt: string | null): D1PreparedStatement[] {
  const target = `SELECT version_id FROM artifact_versions
    WHERE version_id = ?1 AND (?2 IS NULL OR (pinned = 0 AND updated_at = ?2))`;
  return [
    env.DB.prepare(
      `UPDATE objects SET state = 'deleting'
       WHERE r2_key IN (SELECT narinfo_key FROM artifact_version_members WHERE version_id = (${target}))
         AND NOT EXISTS (
           SELECT 1 FROM artifact_version_members m WHERE m.narinfo_key = objects.r2_key AND m.version_id != ?1
         )`,
    ).bind(version.version_id, evaluatedAt),
    env.DB.prepare(`DELETE FROM artifact_versions WHERE version_id = (${target})`).bind(version.version_id, evaluatedAt),
  ];
}

/** Must directly follow the DELETE, because it only records rows that were removed. */
function auditDeletion(env: Bindings, version: VersionRow, actor: string, details: Record<string, unknown>): D1PreparedStatement {
  return auditStatement(env, "version_deleted", actor, `${version.package_name}/${version.version_name}`, {
    versionId: version.version_id, pinned: Boolean(version.pinned), ...details,
  }, "changes() = 1");
}
