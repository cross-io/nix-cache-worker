import type { Bindings } from "../env";
import type { ObjectKind } from "../domain/keys";

export type ObjectRow = {
  r2_key: string;
  kind: ObjectKind;
  etag: string;
  sha256: string | null;
  size: number;
  uploaded_at: string;
  state: string;
};

export type PackageRow = {
  package_name: string;
  created_at: string;
  updated_at: string;
};

export type VersionRow = {
  version_id: string;
  package_name: string;
  version_name: string;
  tags_json: string;
  retention_days: number | null;
  pinned: number;
  registered_at: string;
  updated_at: string;
  state: string;
  registration_token?: string | null;
};

export function now(): string {
  return new Date().toISOString();
}

export async function getObject(env: Bindings, key: string): Promise<ObjectRow | null> {
  return env.DB.prepare("SELECT * FROM objects WHERE r2_key = ?").bind(key).first<ObjectRow>();
}

/**
 * Indexes stored bytes unless the object is being deleted. A narinfo must still
 * hold its NAR reference, which a deletion removes together with the row.
 */
export async function upsertObject(env: Bindings, object: {
  key: string;
  kind: ObjectKind;
  etag: string;
  sha256: string | null;
  size: number;
  state?: string;
}): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT INTO objects (r2_key, kind, etag, sha256, size, uploaded_at, state)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
     WHERE ?2 != 'narinfo' OR EXISTS (SELECT 1 FROM narinfo_refs WHERE narinfo_key = ?1)
     ON CONFLICT(r2_key) DO UPDATE SET etag = excluded.etag, sha256 = excluded.sha256,
       size = excluded.size, state = excluded.state
     WHERE objects.state != 'deleting'`,
  ).bind(object.key, object.kind, object.etag, object.sha256, object.size, now(), object.state ?? "ready").run();
  return result.meta.changes === 1;
}

export async function getVersion(env: Bindings, packageName: string, versionName: string): Promise<VersionRow | null> {
  return env.DB.prepare(
    "SELECT * FROM artifact_versions WHERE package_name = ? AND version_name = ?",
  ).bind(packageName, versionName).first<VersionRow>();
}

export function parseTags(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}
