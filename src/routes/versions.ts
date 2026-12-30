import { Hono } from "hono";
import type { AppEnv } from "../env";
import { AppError } from "../domain/errors";
import { emitAudit } from "../observability";
import { parseTags, type VersionRow } from "../storage/db";
import { findUnreadyMember, registerVersion } from "../storage/versions";
import { requireRole } from "../middleware/auth";

export const versionRoutes = new Hono<AppEnv>();

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;

export function validatePackageName(value: string): string {
  if (!NAME_PATTERN.test(value)) {
    throw new AppError("invalid_package_name", "packageName must be a URL-safe single path segment", 422);
  }
  return value;
}

export function validateVersionName(value: string): string {
  if (!NAME_PATTERN.test(value)) {
    throw new AppError("invalid_version_name", "versionName must be a URL-safe single path segment", 422);
  }
  return value;
}

export function validateTags(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("invalid_tags", "tags must be an object", 422);
  const entries = Object.entries(value);
  if (entries.length > 64) throw new AppError("invalid_tags", "A version may contain at most 64 tags", 422);
  const tags: Record<string, string> = {};
  for (const [key, tagValue] of entries) {
    if (!/^[A-Za-z0-9._~-]{1,64}$/.test(key) || typeof tagValue !== "string" || tagValue.length > 256) {
      throw new AppError("invalid_tags", "Tag keys and values have invalid lengths or characters", 422);
    }
    tags[key] = tagValue;
  }
  return tags;
}

export function validateNonNegativeInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new AppError(`invalid_${field}`, `${field} must be a non-negative integer`, 422);
  if (field === "retention_days" && Number(value) > 36_500) throw new AppError(`invalid_${field}`, `${field} must not exceed 36500 days`, 422);
  return Number(value);
}

function validateMembers(values: unknown): string[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 10_000 || values.some((value) => typeof value !== "string")) {
    throw new AppError("invalid_members", "narinfoKeys must contain between 1 and 10000 strings", 422);
  }
  const keys = [...new Set(values as string[])];
  for (const key of keys) {
    if (!/^[A-Za-z0-9._~-]+\.narinfo$/.test(key)) throw new AppError("invalid_members", `Invalid narinfo key: ${key}`, 422);
  }
  return keys;
}

export function serializeVersion(row: VersionRow): Record<string, unknown> {
  return {
    versionId: row.version_id,
    packageName: row.package_name,
    versionName: row.version_name,
    tags: parseTags(row.tags_json),
    retentionDays: row.retention_days,
    pinned: Boolean(row.pinned),
    registeredAt: row.registered_at,
    updatedAt: row.updated_at,
    state: "active",
  };
}

versionRoutes.put("/api/packages/:packageName/versions/:versionName", requireRole("write"), async (c) => {
  const packageName = validatePackageName(c.req.param("packageName"));
  const versionName = validateVersionName(c.req.param("versionName"));
  const body = await c.req.json<Record<string, unknown>>().catch(() => { throw new AppError("invalid_json", "The request body must be JSON", 400); });
  const narinfoKeys = validateMembers(body.narinfoKeys);
  const tags = validateTags(body.tags);
  const retentionDays = validateNonNegativeInteger(body.retentionDays, "retention_days");
  const version = await registerVersion(c.env, { packageName, versionName, tags, retentionDays, narinfoKeys });
  if (!version) {
    const missing = await findUnreadyMember(c.env, narinfoKeys);
    if (missing) throw new AppError("missing_narinfo", `The narinfo is not indexed: ${missing}`, 424);
    throw new AppError("version_registration_failed", "The version dependencies changed during registration", 409);
  }
  const { versionId, pinned, registeredAt, created } = version;
  await emitAudit(c.env, created ? "version_create" : "version_update", c.get("role"), `${packageName}/${versionName}`, { versionId, members: narinfoKeys.length, tags });
  return c.json({ versionId, packageName, versionName, tags, narinfoKeys, retentionDays, pinned, registeredAt }, created ? 201 : 200);
});
