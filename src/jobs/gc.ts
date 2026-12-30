import type { Bindings } from "../env";
import {
  effectiveRetentionDays,
  groupKey,
  matchingPolicies,
  policyGroupBy,
  type PolicyRow,
} from "../domain/policy";
import type { VersionRow } from "../storage/db";
import { expireVersion } from "./deletion";
import type { JobRow } from "./jobs";

const GC_PAGE_SIZE = 200;
const GC_VERSION_QUERY_BATCH_SIZE = 50;

type GcPayload = { phase?: "protect" | "evaluate"; lastVersionId?: string; policySnapshot?: PolicyRow[] };

async function getPolicies(env: Bindings): Promise<PolicyRow[]> {
  return (await env.DB.prepare("SELECT * FROM gc_policies ORDER BY id").all<PolicyRow>()).results;
}

function defaultRetention(env: Bindings): number {
  const value = Number(env.DEFAULT_RETENTION_DAYS ?? "7");
  return Number.isSafeInteger(value) && value >= 0 ? value : 7;
}

function parsePayload<T>(value: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as T : fallback;
  } catch {
    return fallback;
  }
}

async function savePayload(env: Bindings, jobId: string, payload: GcPayload): Promise<void> {
  await env.DB.prepare("UPDATE jobs SET payload_json = ? WHERE id = ?").bind(JSON.stringify(payload), jobId).run();
}

async function getGcPage(env: Bindings, lastVersionId: string): Promise<VersionRow[]> {
  return (await env.DB.prepare(
    `SELECT * FROM artifact_versions
     WHERE state = 'active' AND version_id > ?
     ORDER BY version_id LIMIT ?`,
  ).bind(lastVersionId, GC_PAGE_SIZE).all<VersionRow>()).results;
}

async function recordGcPage(env: Bindings, jobId: string, versions: VersionRow[], policies: PolicyRow[]): Promise<void> {
  const statements = [];
  for (const row of versions) {
    statements.push(env.DB.prepare(
      "INSERT OR REPLACE INTO gc_scan_versions (job_id, version_id, updated_at) VALUES (?, ?, ?)",
    ).bind(jobId, row.version_id, row.updated_at));
    for (const policy of matchingPolicies(row, policies)) {
      const fields = policyGroupBy(policy);
      if (!fields) continue;
      statements.push(env.DB.prepare(
        `INSERT OR REPLACE INTO gc_policy_matches
         (job_id, version_id, policy_id, group_key, registered_at, keep_count, capacity_versions)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        jobId,
        row.version_id,
        policy.id,
        groupKey(row, fields),
        row.registered_at,
        policy.last_n,
        policy.capacity_versions,
      ));
    }
  }
  for (let offset = 0; offset < statements.length; offset += 100) await env.DB.batch(statements.slice(offset, offset + 100));
}

async function protectedVersionIds(env: Bindings, jobId: string, versions: VersionRow[]): Promise<Set<string>> {
  if (!versions.length) return new Set();
  const protectedIds = new Set<string>();
  for (let offset = 0; offset < versions.length; offset += GC_VERSION_QUERY_BATCH_SIZE) {
    const batch = versions.slice(offset, offset + GC_VERSION_QUERY_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(",");
    const result = await env.DB.prepare(
      `SELECT DISTINCT version_id FROM (
         SELECT version_id, keep_count,
           ROW_NUMBER() OVER (PARTITION BY policy_id, group_key ORDER BY registered_at DESC, version_id DESC) AS position
         FROM gc_policy_matches
         WHERE job_id = ? AND keep_count IS NOT NULL
       ) ranked
       WHERE keep_count > 0 AND position <= keep_count
         AND version_id IN (${placeholders})`,
    ).bind(jobId, ...batch.map((row) => row.version_id)).all<{ version_id: string }>();
    for (const row of result.results) protectedIds.add(row.version_id);
  }
  return protectedIds;
}

async function capacityExcessVersionIds(env: Bindings, jobId: string, versions: VersionRow[]): Promise<Set<string>> {
  if (!versions.length) return new Set();
  const excessIds = new Set<string>();
  for (let offset = 0; offset < versions.length; offset += GC_VERSION_QUERY_BATCH_SIZE) {
    const batch = versions.slice(offset, offset + GC_VERSION_QUERY_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(",");
    const result = await env.DB.prepare(
      `SELECT version_id FROM (
         SELECT version_id, capacity_versions,
           ROW_NUMBER() OVER (PARTITION BY policy_id, group_key ORDER BY registered_at DESC, version_id DESC) AS position
         FROM gc_policy_matches
         WHERE job_id = ? AND capacity_versions IS NOT NULL
       ) ranked
       WHERE capacity_versions IS NOT NULL AND position > capacity_versions
         AND version_id IN (${placeholders})`,
    ).bind(jobId, ...batch.map((row) => row.version_id)).all<{ version_id: string }>();
    for (const row of result.results) excessIds.add(row.version_id);
  }
  return excessIds;
}

async function gcSnapshots(env: Bindings, jobId: string, versions: VersionRow[]): Promise<Map<string, string>> {
  if (!versions.length) return new Map();
  const snapshots = new Map<string, string>();
  for (let offset = 0; offset < versions.length; offset += GC_VERSION_QUERY_BATCH_SIZE) {
    const batch = versions.slice(offset, offset + GC_VERSION_QUERY_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(",");
    const result = await env.DB.prepare(
      `SELECT version_id, updated_at FROM gc_scan_versions
       WHERE job_id = ? AND version_id IN (${placeholders})`,
    ).bind(jobId, ...batch.map((row) => row.version_id)).all<{ version_id: string; updated_at: string }>();
    for (const row of result.results) snapshots.set(row.version_id, row.updated_at);
  }
  return snapshots;
}

async function clearScan(env: Bindings, jobId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM gc_policy_matches WHERE job_id = ?").bind(jobId),
    env.DB.prepare("DELETE FROM gc_scan_versions WHERE job_id = ?").bind(jobId),
  ]);
}

/** Runs one page of the scan and returns whether the scan is finished. */
export async function processGc(env: Bindings, job: JobRow): Promise<boolean> {
  const payload = parsePayload<GcPayload>(job.payload_json, { phase: "protect", lastVersionId: "" });
  const policies = payload.policySnapshot ?? await getPolicies(env);
  const versions = await getGcPage(env, payload.lastVersionId ?? "");
  const lastPage = versions.length < GC_PAGE_SIZE;
  const lastVersionId = lastPage ? "" : versions.at(-1)?.version_id ?? "";

  if ((payload.phase ?? "protect") === "protect") {
    await recordGcPage(env, job.id, versions, policies);
    await savePayload(env, job.id, { ...payload, policySnapshot: policies, phase: lastPage ? "evaluate" : "protect", lastVersionId });
    return false;
  }

  await expireVersions(env, job.id, versions, policies);
  if (lastPage) await clearScan(env, job.id);
  else await savePayload(env, job.id, { ...payload, policySnapshot: policies, phase: "evaluate", lastVersionId });
  return lastPage;
}

async function expireVersions(env: Bindings, jobId: string, versions: VersionRow[], policies: PolicyRow[]): Promise<void> {
  const protectedIds = await protectedVersionIds(env, jobId, versions);
  const capacityExcessIds = await capacityExcessVersionIds(env, jobId, versions);
  const snapshots = await gcSnapshots(env, jobId, versions);
  const retentionDays = defaultRetention(env);
  const timestamp = Date.now();
  for (const row of versions) {
    if (snapshots.get(row.version_id) !== row.updated_at || row.pinned || protectedIds.has(row.version_id)) continue;
    const retention = effectiveRetentionDays(row, policies, retentionDays);
    if (!capacityExcessIds.has(row.version_id) && timestamp - Date.parse(row.registered_at) < retention * 24 * 60 * 60 * 1000) continue;
    await expireVersion(env, row);
  }
}
