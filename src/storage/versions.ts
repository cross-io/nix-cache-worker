import type { Bindings } from "../env";
import { now } from "./db";

export type VersionDeclaration = {
  packageName: string;
  versionName: string;
  tags: Record<string, string>;
  retentionDays: number | null;
  /** Without duplicates. */
  narinfoKeys: string[];
};

export type RegisteredVersion = { versionId: string; pinned: boolean; registeredAt: string; created: boolean };

/** Members of the JSON array ?1 whose narinfo and NAR are both ready. CROSS JOIN keeps the array as the outer loop. */
const READY_MEMBERS = `json_each(?1) member
  CROSS JOIN objects narinfo ON narinfo.r2_key = member.value AND narinfo.state = 'ready'
  CROSS JOIN narinfo_refs ref ON ref.narinfo_key = member.value
  CROSS JOIN objects nar ON nar.r2_key = ref.nar_key AND nar.state = 'ready'`;

/**
 * Stores a complete version declaration in one transaction. Returns null, and
 * stores no part of it, unless every member is ready.
 */
export async function registerVersion(env: Bindings, declaration: VersionDeclaration): Promise<RegisteredVersion | null> {
  const { packageName, versionName, tags, retentionDays } = declaration;
  const members = JSON.stringify(declaration.narinfoKeys);
  const newVersionId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const registeredAt = now();
  // The token identifies the row written below, so the membership statements
  // have no target if the readiness check failed.
  const written = "SELECT version_id FROM artifact_versions WHERE package_name = ?2 AND version_name = ?3 AND registration_token = ?4";
  const [, stored] = await env.DB.batch<{ version_id: string; pinned: number }>([
    env.DB.prepare(
      "INSERT INTO artifact_packages (package_name, created_at, updated_at) VALUES (?1, ?2, ?2) ON CONFLICT DO NOTHING",
    ).bind(packageName, registeredAt),
    env.DB.prepare(
      `INSERT INTO artifact_versions (version_id, package_name, version_name, tags_json, retention_days,
         registered_at, updated_at, registration_token, file_count, total_bytes)
       SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, SUM(members) + COUNT(*), SUM(bytes)
       FROM (SELECT COUNT(*) AS members, SUM(narinfo.size) + nar.size AS bytes FROM ${READY_MEMBERS} GROUP BY nar.r2_key)
       HAVING SUM(members) = json_array_length(?1)
       ON CONFLICT(package_name, version_name) DO UPDATE SET tags_json = excluded.tags_json, retention_days = excluded.retention_days,
         registered_at = excluded.registered_at, updated_at = excluded.updated_at, registration_token = excluded.registration_token,
         file_count = excluded.file_count, total_bytes = excluded.total_bytes
       RETURNING version_id, pinned`,
    ).bind(members, newVersionId, packageName, versionName, JSON.stringify(tags), retentionDays, registeredAt, token),
    env.DB.prepare(
      `DELETE FROM artifact_version_members WHERE version_id = (${written})
       AND narinfo_key NOT IN (SELECT value FROM json_each(?1))`,
    ).bind(members, packageName, versionName, token),
    env.DB.prepare(
      `INSERT OR IGNORE INTO artifact_version_members (version_id, narinfo_key)
       SELECT version.version_id, member.value FROM (${written}) version CROSS JOIN json_each(?1) member`,
    ).bind(members, packageName, versionName, token),
  ]);
  const version = stored.results[0];
  if (!version) return null;
  return { versionId: version.version_id, pinned: Boolean(version.pinned), registeredAt, created: version.version_id === newVersionId };
}

/** Returns the first key that cannot be registered yet. */
export async function findUnreadyMember(env: Bindings, narinfoKeys: string[]): Promise<string | null> {
  return env.DB.prepare(
    `SELECT value FROM json_each(?1) WHERE value NOT IN (SELECT member.value FROM ${READY_MEMBERS}) LIMIT 1`,
  ).bind(JSON.stringify(narinfoKeys)).first<string>("value");
}
