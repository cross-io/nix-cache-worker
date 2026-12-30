import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { AppError } from "../domain/errors";
import {
  isRetentionField,
  isRetentionOperator,
  type Policy,
  type RetentionCondition,
  type RetentionField,
} from "../domain/policy";
import { DAY_MS, type EvaluatedVersion } from "../domain/retention";
import { emitAudit } from "../observability";
import { deleteVersion } from "../jobs/deletion";
import { getJob, scheduleGcJob } from "../jobs/jobs";
import { runJobs } from "../jobs/runner";
import { getVersion, now, parseTags, type VersionRow } from "../storage/db";
import { defaultRetentionDays, loadPolicies, loadRetention } from "../storage/retention";
import { serializeVersion, validateNonNegativeInteger, validatePackageName, validateTags, validateVersionName } from "./versions";
import { requireRole } from "../middleware/auth";

export const adminRoutes = new Hono<AppEnv>();
adminRoutes.use("/api/admin/*", requireRole("admin"));

type FileRow = {
  kind: "nar" | "narinfo";
  key: string;
  size: number | null;
  state: string | null;
};

const SECOND_MS = 1000;

function remainingRetentionDays(row: VersionRow, durationDays: number): number {
  const expiresAt = Date.parse(row.registered_at) + durationDays * DAY_MS;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / DAY_MS));
}

function remainingRetentionSeconds(row: VersionRow, durationDays: number): number {
  const remaining = (Date.parse(row.registered_at) + durationDays * DAY_MS - Date.now()) / SECOND_MS;
  return remaining < 0 ? Math.floor(remaining) : Math.ceil(remaining);
}

async function loadVersion(env: AppEnv["Bindings"], packageName: string, versionName: string): Promise<EvaluatedVersion> {
  const found = (await loadRetention(env)).find(({ version }) => version.package_name === packageName && version.version_name === versionName);
  if (!found) throw new AppError("not_found", "The version was not found", 404);
  return found;
}

function matchesQuery(version: VersionRow, lowerCaseQuery: string): boolean {
  return [version.package_name, version.version_name, version.tags_json].some((text) => text.toLowerCase().includes(lowerCaseQuery));
}

async function getVersionFiles(env: AppEnv["Bindings"], versionId: string): Promise<FileRow[]> {
  const result = await env.DB.prepare(
    `SELECT m.narinfo_key, r.nar_key,
            ni.size AS narinfo_size, ni.state AS narinfo_state,
            n.size AS nar_size, n.state AS nar_state
     FROM artifact_version_members m
     JOIN narinfo_refs r ON r.narinfo_key = m.narinfo_key
     LEFT JOIN objects ni ON ni.r2_key = m.narinfo_key
     LEFT JOIN objects n ON n.r2_key = r.nar_key
     WHERE m.version_id = ? ORDER BY m.narinfo_key`,
  ).bind(versionId).all<{
    narinfo_key: string;
    nar_key: string;
    narinfo_size: number | null;
    narinfo_state: string | null;
    nar_size: number | null;
    nar_state: string | null;
  }>();
  const files = new Map<string, FileRow>();
  for (const row of result.results) {
    if (!files.has(row.narinfo_key)) files.set(row.narinfo_key, { kind: "narinfo", key: row.narinfo_key, size: row.narinfo_size, state: row.narinfo_state });
    if (!files.has(row.nar_key)) files.set(row.nar_key, { kind: "nar", key: row.nar_key, size: row.nar_size, state: row.nar_state });
  }
  return [...files.values()].sort((left, right) => left.key.localeCompare(right.key));
}

async function versionSummary(env: AppEnv["Bindings"], { version, retention }: EvaluatedVersion, includeFiles = false): Promise<Record<string, unknown>> {
  const files = await getVersionFiles(env, version.version_id);
  const isPersistent = Boolean(version.pinned) || retention.protectedByKeepLatest;
  return {
    ...serializeVersion(version),
    fileCount: files.length,
    bytes: files.reduce((sum, file) => sum + (file.size ?? 0), 0),
    effectiveRetentionDays: retention.days,
    protectedByKeepLatest: retention.protectedByKeepLatest,
    capacityExceeded: !isPersistent && retention.overCapacity,
    retentionState: isPersistent ? "persistent" : `${retention.days} days`,
    retentionRemainingDays: isPersistent ? null : remainingRetentionDays(version, retention.days),
    retentionRemainingSeconds: isPersistent ? null : remainingRetentionSeconds(version, retention.days),
    ...(includeFiles ? { files } : {}),
  };
}

async function packageResponse(env: AppEnv["Bindings"], packageName: string, evaluated: EvaluatedVersion[]): Promise<Record<string, unknown>> {
  const versions = await Promise.all(evaluated.map((version) => versionSummary(env, version)));
  return {
    packageName,
    versionCount: versions.length,
    pinnedVersionCount: versions.filter((version) => version.pinned).length,
    bytes: versions.reduce((sum, version) => sum + Number(version.bytes), 0),
    versions,
  };
}

adminRoutes.get("/api/admin/overview", async (c) => {
  const [versions, objects, unclassified] = await Promise.all([
    c.env.DB.prepare(
      `SELECT COUNT(*) AS version_count,
              COUNT(DISTINCT package_name) AS package_count,
              COALESCE(SUM(pinned), 0) AS pinned_count
       FROM artifact_versions`,
    ).first<{ version_count: number; package_count: number; pinned_count: number }>(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS object_count, COALESCE(SUM(size), 0) AS bytes,
              COALESCE(SUM(CASE WHEN kind = 'narinfo' THEN 1 ELSE 0 END), 0) AS narinfo_count,
              COALESCE(SUM(CASE WHEN kind = 'nar' THEN 1 ELSE 0 END), 0) AS nar_count
       FROM objects WHERE state = 'ready'`,
    ).first<{ object_count: number; bytes: number; narinfo_count: number; nar_count: number }>(),
    c.env.DB.prepare(
      `SELECT COUNT(*) AS object_count, COALESCE(SUM(o.size), 0) AS bytes
       FROM objects o
       WHERE o.state = 'ready'
         AND NOT EXISTS (
           SELECT 1 FROM artifact_version_members m
           WHERE m.narinfo_key = o.r2_key
              OR m.narinfo_key IN (SELECT r.narinfo_key FROM narinfo_refs r WHERE r.nar_key = o.r2_key)
         )`,
    ).first<{ object_count: number; bytes: number }>(),
  ]);
  return c.json({
    packages: Number(versions?.package_count ?? 0),
    versions: Number(versions?.version_count ?? 0),
    pinnedVersions: Number(versions?.pinned_count ?? 0),
    cacheObjects: Number(objects?.object_count ?? 0),
    narinfos: Number(objects?.narinfo_count ?? 0),
    nars: Number(objects?.nar_count ?? 0),
    indexedBytes: Number(objects?.bytes ?? 0),
    unclassifiedObjects: Number(unclassified?.object_count ?? 0),
    unclassifiedBytes: Number(unclassified?.bytes ?? 0),
    defaultRetentionDays: defaultRetentionDays(c.env),
  });
});

adminRoutes.get("/api/admin/packages", async (c) => {
  const query = c.req.query("q")?.toLowerCase() ?? "";
  const requestedLimit = Number(c.req.query("limit") ?? "50");
  const requestedOffset = Number(c.req.query("offset") ?? "0");
  const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
  const offset = Number.isSafeInteger(requestedOffset) ? Math.max(requestedOffset, 0) : 0;
  const matching = (await loadRetention(c.env)).filter(({ version }) => matchesQuery(version, query));
  const packages = [...Map.groupBy(matching, ({ version }) => version.package_name)].sort(([left], [right]) => (left < right ? -1 : 1));
  const page = packages.slice(offset, offset + limit);
  return c.json({
    items: await Promise.all(page.map(([packageName, versions]) => packageResponse(c.env, packageName, versions))),
    total: packages.length,
    offset,
    limit,
  });
});

adminRoutes.get("/api/admin/packages/:packageName/versions/:versionName", async (c) => {
  const packageName = validatePackageName(c.req.param("packageName"));
  const versionName = validateVersionName(c.req.param("versionName"));
  return c.json(await versionSummary(c.env, await loadVersion(c.env, packageName, versionName), true));
});

adminRoutes.get("/api/admin/packages/:packageName", async (c) => {
  const packageName = validatePackageName(c.req.param("packageName"));
  const versions = (await loadRetention(c.env)).filter(({ version }) => version.package_name === packageName);
  if (!versions.length) throw new AppError("not_found", "The package was not found", 404);
  return c.json(await packageResponse(c.env, packageName, versions));
});

adminRoutes.patch("/api/admin/packages/:packageName/versions/:versionName", async (c) => {
  const packageName = validatePackageName(c.req.param("packageName"));
  const versionName = validateVersionName(c.req.param("versionName"));
  const row = await getVersion(c.env, packageName, versionName);
  if (!row) throw new AppError("not_found", "The version was not found", 404);
  const body = await c.req.json<Record<string, unknown>>().catch(() => { throw new AppError("invalid_json", "The request body must be JSON", 400); });
  const tags = body.tags === undefined ? parseTags(row.tags_json) : validateTags(body.tags);
  const retentionDays = body.retentionDays === undefined ? row.retention_days : validateNonNegativeInteger(body.retentionDays, "retention_days");
  const updated = await c.env.DB.prepare("UPDATE artifact_versions SET tags_json = ?, retention_days = ?, updated_at = ? WHERE version_id = ?")
    .bind(JSON.stringify(tags), retentionDays, now(), row.version_id).run();
  if (updated.meta.changes !== 1) throw new AppError("not_found", "The version was not found", 404);
  await emitAudit(c.env, "version_update", c.get("role"), `${packageName}/${versionName}`, { versionId: row.version_id, tags, retentionDays });
  return c.json(await versionSummary(c.env, await loadVersion(c.env, packageName, versionName)));
});

async function setPin(c: Context<AppEnv>, pinned: boolean): Promise<Response> {
  const packageName = validatePackageName(c.req.param("packageName") ?? "");
  const versionName = validateVersionName(c.req.param("versionName") ?? "");
  const row = await getVersion(c.env, packageName, versionName);
  if (!row) throw new AppError("not_found", "The version was not found", 404);
  const updated = await c.env.DB.prepare("UPDATE artifact_versions SET pinned = ?, updated_at = ? WHERE version_id = ?")
    .bind(pinned ? 1 : 0, now(), row.version_id).run();
  if (updated.meta.changes !== 1) throw new AppError("not_found", "The version was not found", 404);
  await emitAudit(c.env, pinned ? "version_pin" : "version_unpin", c.get("role"), `${packageName}/${versionName}`, { versionId: row.version_id });
  return c.json({ versionId: row.version_id, packageName, versionName, pinned });
}

adminRoutes.put("/api/admin/packages/:packageName/versions/:versionName/pin", async (c) => setPin(c, true));
adminRoutes.delete("/api/admin/packages/:packageName/versions/:versionName/pin", async (c) => setPin(c, false));

adminRoutes.delete("/api/admin/packages/:packageName/versions/:versionName", async (c) => {
  const packageName = validatePackageName(c.req.param("packageName"));
  const versionName = validateVersionName(c.req.param("versionName"));
  const body = await c.req.json<{ confirmPackageName?: string; confirmVersionName?: string; reason?: string }>().catch(() => { throw new AppError("invalid_json", "The request body must be JSON", 400); });
  if (body.confirmPackageName !== packageName || body.confirmVersionName !== versionName) {
    throw new AppError("confirmation_required", "confirmPackageName and confirmVersionName must match the target", 422);
  }
  if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 512) throw new AppError("reason_required", "A deletion reason is required", 422);
  const row = await getVersion(c.env, packageName, versionName);
  if (!row) throw new AppError("not_found", "The version was not found", 404);
  const jobId = await deleteVersion(c.env, row, c.get("role"), body.reason);
  if (!jobId) throw new AppError("not_found", "The version was not found", 404);
  c.executionCtx.waitUntil(runJobs(c.env));
  return c.json({ jobId, status: "queued", versionId: row.version_id, packageName, versionName }, 202);
});

adminRoutes.get("/api/admin/jobs/:jobId", async (c) => {
  const job = await getJob(c.env, c.req.param("jobId"));
  if (!job) throw new AppError("not_found", "The job was not found", 404);
  return c.json(job);
});

adminRoutes.post("/api/admin/gc", async (c) => {
  const scheduled = await scheduleGcJob(c.env, c.get("role"), { reason: "manual" });
  await emitAudit(c.env, "gc_requested", c.get("role"), null, { jobId: scheduled.id, reused: !scheduled.created });
  c.executionCtx.waitUntil(runJobs(c.env));
  return c.json({ jobId: scheduled.id, status: scheduled.status, reused: !scheduled.created }, 202);
});

type PolicyPayload = Omit<Policy, "id" | "conditions" | "groupBy"> & { conditions: RetentionCondition[]; groupBy: RetentionField[] };

const MAX_KEEP_LATEST_VERSIONS = 100_000;
const MAX_RETENTION_DAYS = 36_500;

function validatePolicyBody(body: Record<string, unknown>): PolicyPayload {
  const name = typeof body.name === "string" ? body.name : "";
  if (!/^[A-Za-z0-9._~-]{1,64}$/.test(name)) throw new AppError("invalid_policy", "Policy name is invalid", 422);
  const rawConditions = body.conditions ?? [];
  if (!Array.isArray(rawConditions) || rawConditions.length > 32) throw new AppError("invalid_policy", "conditions must contain at most 32 items", 422);
  const conditions: RetentionCondition[] = [];
  for (const item of rawConditions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new AppError("invalid_policy", "A condition must be an object", 422);
    const condition = item as Record<string, unknown>;
    if (typeof condition.field !== "string" || !isRetentionField(condition.field)) throw new AppError("invalid_policy", "A condition field is invalid", 422);
    if (typeof condition.operator !== "string" || !isRetentionOperator(condition.operator)) throw new AppError("invalid_policy", "A condition operator is invalid", 422);
    if (typeof condition.value !== "string" || condition.value.length > 256) throw new AppError("invalid_policy", "A condition value is invalid", 422);
    if (condition.negate !== undefined && typeof condition.negate !== "boolean") throw new AppError("invalid_policy", "A condition negate flag is invalid", 422);
    conditions.push({ field: condition.field, operator: condition.operator, value: condition.value, negate: condition.negate === true });
  }

  const rawGroupBy = body.groupBy ?? [];
  if (!Array.isArray(rawGroupBy) || rawGroupBy.length > 16 || rawGroupBy.some((field) => typeof field !== "string" || !isRetentionField(field))) {
    throw new AppError("invalid_policy", "groupBy contains an invalid field", 422);
  }
  const groupBy = [...new Set(rawGroupBy as string[])] as RetentionField[];

  const parse = (value: unknown, field: string, maximum: number, unit: string): number | null => {
    if (value === null || value === undefined) return null;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
      throw new AppError("invalid_policy", `${field} must be a non-negative integer no greater than ${maximum} ${unit}`, 422);
    }
    return value;
  };
  const lastN = parse(body.lastN, "lastN", MAX_KEEP_LATEST_VERSIONS, "versions");
  const durationDays = parse(body.durationDays, "durationDays", MAX_RETENTION_DAYS, "days");
  const capacityVersions = parse(body.capacityVersions, "capacityVersions", MAX_KEEP_LATEST_VERSIONS, "versions");
  if (lastN === null && durationDays === null && capacityVersions === null) {
    throw new AppError("invalid_policy", "Set lastN, durationDays, capacityVersions, or at least one action", 422);
  }
  return { name, conditions, groupBy, lastN, durationDays, capacityVersions };
}

function serializePolicy(policy: Policy): Record<string, unknown> {
  return { ...policy, conditions: policy.conditions ?? [], groupBy: policy.groupBy ?? [] };
}

adminRoutes.get("/api/admin/policies", async (c) => {
  return c.json({ items: (await loadPolicies(c.env)).map(serializePolicy) });
});

adminRoutes.post("/api/admin/policies", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => { throw new AppError("invalid_json", "The request body must be JSON", 400); });
  const policy = validatePolicyBody(body);
  const timestamp = now();
  const result = await c.env.DB.prepare(
    "INSERT INTO gc_policies (name, conditions_json, group_by_json, last_n, duration_days, capacity_versions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(policy.name, JSON.stringify(policy.conditions), JSON.stringify(policy.groupBy), policy.lastN, policy.durationDays, policy.capacityVersions, timestamp, timestamp).run();
  await emitAudit(c.env, "policy_create", c.get("role"), policy.name);
  return c.json({ id: result.meta.last_row_id, ...policy }, 201);
});

adminRoutes.put("/api/admin/policies/:policyId", async (c) => {
  const id = Number(c.req.param("policyId"));
  if (!Number.isSafeInteger(id)) throw new AppError("invalid_policy", "Policy ID is invalid", 422);
  const body = await c.req.json<Record<string, unknown>>().catch(() => { throw new AppError("invalid_json", "The request body must be JSON", 400); });
  const policy = validatePolicyBody(body);
  const result = await c.env.DB.prepare(
    "UPDATE gc_policies SET name = ?, conditions_json = ?, group_by_json = ?, last_n = ?, duration_days = ?, capacity_versions = ?, updated_at = ? WHERE id = ?",
  ).bind(policy.name, JSON.stringify(policy.conditions), JSON.stringify(policy.groupBy), policy.lastN, policy.durationDays, policy.capacityVersions, now(), id).run();
  if (result.meta.changes === 0) throw new AppError("not_found", "The policy was not found", 404);
  await emitAudit(c.env, "policy_update", c.get("role"), String(id));
  return c.json({ id, ...policy });
});

adminRoutes.delete("/api/admin/policies/:policyId", async (c) => {
  const id = Number(c.req.param("policyId"));
  if (!Number.isSafeInteger(id)) throw new AppError("invalid_policy", "Policy ID is invalid", 422);
  const result = await c.env.DB.prepare("DELETE FROM gc_policies WHERE id = ?").bind(id).run();
  if (result.meta.changes === 0) throw new AppError("not_found", "The policy was not found", 404);
  await emitAudit(c.env, "policy_delete", c.get("role"), String(id));
  return c.body(null, 204);
});
