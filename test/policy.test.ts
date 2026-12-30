import { describe, expect, it } from "vitest";
import { fieldReader, matchesPolicy, parsePolicy, type Policy } from "../src/domain/policy";
import { DAY_MS, evaluateRetention, isExpired } from "../src/domain/retention";
import type { VersionRow } from "../src/storage/db";

function version(id: string, packageName: string, versionName: string, tags: Record<string, string>, registeredAt: string): VersionRow {
  return {
    version_id: id,
    package_name: packageName,
    version_name: versionName,
    tags_json: JSON.stringify(tags),
    retention_days: null,
    pinned: 0,
    registered_at: registeredAt,
    updated_at: registeredAt,
    file_count: 0,
    total_bytes: 0,
  };
}

function policy(id: number, conditions: unknown[], groupBy: string[], lastN: number | null, durationDays: number | null, capacityVersions: number | null = null): Policy {
  return parsePolicy({
    id,
    name: `policy-${id}`,
    conditions_json: JSON.stringify(conditions),
    group_by_json: JSON.stringify(groupBy),
    last_n: lastN,
    duration_days: durationDays,
    capacity_versions: capacityVersions,
  });
}

/** Evaluates versions given in any order and returns the retention by version ID. */
function evaluate(versions: VersionRow[], policies: Policy[]) {
  const newestFirst = [...versions].sort((left, right) => (left.registered_at < right.registered_at ? 1 : -1));
  return Object.fromEntries(evaluateRetention(newestFirst, policies, 7).map(({ version, retention }) => [version.version_id, retention]));
}

describe("structured retention policies", () => {
  it("has no hidden keep-latest fallback when the seeded rule is removed", () => {
    const row = version("1", "app", "1", { channel: "stable" }, "2026-08-01T00:00:00.000Z");
    expect(evaluate([row], [])).toEqual({ 1: { days: 7, protectedByKeepLatest: false, overCapacity: false } });
  });

  it("matches all fields and operators, with per-condition negation", () => {
    const row = version("1", "hello-app", "2026.08", { channel: "stable", system: "x86_64" }, "2026-08-01T00:00:00.000Z");
    const rule = policy(1, [
      { field: "pkg_name", operator: "starts_with", value: "hello" },
      { field: "pkg_version", operator: "ends_with", value: ".08" },
      { field: "pkg_tags", operator: "contains", value: "channel=stable" },
      { field: "pkg_tag:system", operator: "equals", value: "arm64", negate: true },
    ], [], null, 30);
    expect(fieldReader(row)("pkg_tags")).toBe("channel=stable,system=x86_64");
    expect(matchesPolicy(fieldReader(row), rule)).toBe(true);
    expect(matchesPolicy(fieldReader({ ...row, version_name: "2026.07" }), rule)).toBe(false);
  });

  it("ignores a policy whose stored JSON is invalid", () => {
    const row = version("1", "app", "1", {}, "2026-08-01T00:00:00.000Z");
    const stored = { id: 1, name: "broken", last_n: 1, duration_days: 30, capacity_versions: 0 };
    const brokenConditions = parsePolicy({ ...stored, conditions_json: "{", group_by_json: "[]" });
    const brokenGroups = parsePolicy({ ...stored, conditions_json: "[]", group_by_json: '["unknown"]' });
    expect(evaluate([row], [brokenConditions])[1]).toEqual({ days: 7, protectedByKeepLatest: false, overCapacity: false });
    expect(evaluate([row], [brokenGroups])[1]).toEqual({ days: 30, protectedByKeepLatest: false, overCapacity: false });
  });

  it("protects last N versions independently in each computed group", () => {
    const oldStable = version("stable-old", "app", "old", { channel: "stable" }, "2026-08-01T00:00:00.000Z");
    const newStable = version("stable-new", "app", "new", { channel: "stable" }, "2026-08-03T00:00:00.000Z");
    const beta = version("beta", "app", "beta", { channel: "beta" }, "2026-08-02T00:00:00.000Z");
    const rule = policy(1, [{ field: "pkg_name", operator: "equals", value: "app" }], ["pkg_tag:channel"], 1, 30);
    const result = evaluate([oldStable, newStable, beta], [rule]);
    expect(Object.entries(result).filter(([, retention]) => retention.protectedByKeepLatest).map(([id]) => id).sort()).toEqual(["beta", "stable-new"]);
  });

  it("unions keep-latest grants and chooses the largest duration", () => {
    const old = version("old", "app", "old", { channel: "stable" }, "2026-08-01T00:00:00.000Z");
    const newest = version("new", "app", "new", { channel: "stable" }, "2026-08-03T00:00:00.000Z");
    const broad = policy(1, [], ["pkg_name"], 1, 30);
    const byChannel = policy(2, [{ field: "pkg_tag:channel", operator: "equals", value: "stable" }], ["pkg_tag:channel"], 2, 90);
    expect(evaluate([old, newest], [broad, byChannel]).old).toEqual({ days: 90, protectedByKeepLatest: true, overCapacity: false });
    expect(evaluate([{ ...old, retention_days: 0 }, newest], [broad]).old.days).toBe(0);
  });

  it("expires versions by age or capacity unless they are pinned or kept", () => {
    const row = version("1", "app", "1", {}, "2026-08-01T00:00:00.000Z");
    const registered = Date.parse(row.registered_at);
    const base = { days: 7, protectedByKeepLatest: false, overCapacity: false };
    const expired = (retention: Partial<typeof base>, age: number, pinned = 0) => isExpired({ version: { ...row, pinned }, retention: { ...base, ...retention } }, registered + age);
    expect([expired({}, 7 * DAY_MS - 1), expired({}, 7 * DAY_MS)]).toEqual([false, true]);
    expect([expired({ overCapacity: true }, 0), expired({ overCapacity: true }, 0, 1), expired({ overCapacity: true, protectedByKeepLatest: true }, 0)]).toEqual([true, false, false]);
  });
});
