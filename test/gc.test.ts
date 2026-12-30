import { beforeEach, describe, expect, it } from "vitest";
import { api, daysAgo, objectExists, publish, register, runCron, runCronUntilIdle, setAge, setUploadAge, setupWorker, testEnv, uploadPath, versionNames } from "./helpers";

setupWorker();

const GONE = { r2: false, d1: false };
const KEPT = { r2: true, d1: true };

async function replacePolicies(...policies: Record<string, unknown>[]): Promise<void> {
  const { body } = await api("GET", "/api/admin/policies");
  for (const policy of body.items) await api("DELETE", `/api/admin/policies/${policy.id}`);
  for (const policy of policies) expect((await api("POST", "/api/admin/policies", policy)).status).toBe(201);
}

describe("automatic garbage collection", () => {
  beforeEach(() => replacePolicies());

  it("removes expired versions with their objects and keeps fresh ones", async () => {
    const expired = await publish("age", "old", { ageDays: 8 });
    const fresh = await publish("age", "new", { ageDays: 6 });
    await runCronUntilIdle();
    expect(await versionNames("age")).toEqual(["new"]);
    expect([await objectExists(expired.narinfo), await objectExists(expired.nar)]).toEqual([GONE, GONE]);
    expect([await objectExists(fresh.narinfo), await objectExists(fresh.nar)]).toEqual([KEPT, KEPT]);
  });

  it("keeps the newest versions of every group and orders them by registration time", async () => {
    await replacePolicies({ name: "keep-two", groupBy: ["pkg_name", "pkg_tag:channel"], lastN: 2 });
    for (const [version, age] of [["1", 12], ["3", 11], ["2", 10]] as const) await publish("keep", version, { tags: { channel: "stable" }, ageDays: age });
    await publish("keep", "beta", { tags: { channel: "beta" }, ageDays: 20 });
    await publish("keep-other", "1", { tags: { channel: "stable" }, ageDays: 20 });
    await runCronUntilIdle();
    expect(await versionNames("keep")).toEqual(["2", "3", "beta"]);
    expect(await versionNames("keep-other")).toEqual(["1"]);
  });

  it("never removes pinned versions", async () => {
    await publish("pin", "pinned", { ageDays: 100 });
    await publish("pin", "loose", { ageDays: 100 });
    expect((await api("PUT", "/api/admin/packages/pin/versions/pinned/pin")).status).toBe(200);
    await runCronUntilIdle();
    expect(await versionNames("pin")).toEqual(["pinned"]);
  });

  it("prefers the version override and otherwise the longest matching duration", async () => {
    await replacePolicies(
      { name: "short", conditions: [{ field: "pkg_name", operator: "equals", value: "duration" }], durationDays: 10 },
      { name: "long", conditions: [{ field: "pkg_tag:tier", operator: "equals", value: "gold" }], durationDays: 30 },
    );
    await publish("duration", "gold-20", { tags: { tier: "gold" }, ageDays: 20 });
    await publish("duration", "plain-20", { ageDays: 20 });
    await publish("duration", "plain-9", { ageDays: 9 });
    await publish("duration", "override", { tags: { tier: "gold" }, retentionDays: 1, ageDays: 2 });
    await runCronUntilIdle();
    expect(await versionNames("duration")).toEqual(["gold-20", "plain-9"]);
  });

  it("enforces capacity before expiry without overriding protection", async () => {
    await replacePolicies(
      { name: "capacity", conditions: [{ field: "pkg_name", operator: "equals", value: "capacity" }], groupBy: ["pkg_name"], capacityVersions: 2 },
      { name: "keep-beta", conditions: [{ field: "pkg_tag:channel", operator: "equals", value: "beta" }], groupBy: ["pkg_name"], lastN: 1 },
    );
    await publish("capacity", "pinned", { ageDays: 5 });
    await api("PUT", "/api/admin/packages/capacity/versions/pinned/pin");
    await publish("capacity", "beta", { tags: { channel: "beta" }, ageDays: 4 });
    await publish("capacity", "third", { ageDays: 3 });
    await publish("capacity", "second", { ageDays: 2 });
    await publish("capacity", "first", { ageDays: 1 });
    await runCronUntilIdle();
    expect(await versionNames("capacity")).toEqual(["beta", "first", "pinned", "second"]);
  });

  it("keeps narinfos and NARs that a live version still needs", async () => {
    const shared = await uploadPath("gc-shared");
    const sameNar = await uploadPath("gc-same-nar", "gc-shared");
    const own = await uploadPath("gc-own");
    await register("sharing", "old", [shared, own]);
    await register("sharing", "older", [shared]);
    await register("sharing", "live", [sameNar]);
    await setAge("sharing", "old", 9);
    await setAge("sharing", "older", 10);
    await runCronUntilIdle();
    expect(await versionNames("sharing")).toEqual(["live"]);
    expect([await objectExists(shared.narinfo), await objectExists(own.nar)]).toEqual([GONE, GONE]);
    expect([await objectExists(sameNar.narinfo), await objectExists(shared.nar)]).toEqual([KEPT, KEPT]);
  });

  it("removes objects that no version needs after the default retention", async () => {
    const old = await uploadPath("loose-old");
    const recent = await uploadPath("loose-recent");
    const registered = await uploadPath("loose-registered");
    const sharesNar = await uploadPath("loose-shares-nar", "loose-registered");
    const narOnly = await uploadPath("loose-nar-only");
    const uploading = await uploadPath("loose-uploading");
    await register("loose", "1", [registered]);
    await testEnv.DB.batch([
      testEnv.DB.prepare("DELETE FROM narinfo_refs WHERE narinfo_key = ?").bind(narOnly.narinfo),
      testEnv.DB.prepare("DELETE FROM objects WHERE r2_key = ?").bind(narOnly.narinfo),
      testEnv.DB.prepare("UPDATE objects SET state = 'pending' WHERE r2_key = ?").bind(uploading.narinfo),
    ]);
    for (const path of [old, registered, sharesNar, narOnly]) await setUploadAge(path, 8);
    await setUploadAge(recent, 6);
    await testEnv.DB.prepare("UPDATE objects SET uploaded_at = ? WHERE r2_key = ?").bind(daysAgo(8), uploading.nar).run();
    await runCronUntilIdle();
    for (const key of [old.narinfo, old.nar, sharesNar.narinfo, narOnly.nar]) expect([key, await objectExists(key)]).toEqual([key, GONE]);
    for (const key of [recent.narinfo, recent.nar, registered.narinfo, registered.nar, uploading.nar]) expect([key, await objectExists(key)]).toEqual([key, KEPT]);
    const audit = await testEnv.DB.prepare("SELECT actor, details_json FROM audit_log WHERE action = 'unclassified_expired'").all();
    expect(audit.results).toEqual([{ actor: "gc", details_json: '{"objects":3}' }]);
  });

  it("removes unclassified objects beyond one page and records each page", async () => {
    await testEnv.DB.prepare(
      `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1001)
       INSERT INTO objects (r2_key, kind, etag, sha256, size, uploaded_at, state)
       SELECT 'nar/loose-page-' || i || '.nar', 'nar', 'etag', 'sha', 1, ?, 'ready' FROM s`,
    ).bind(daysAgo(8)).run();
    await runCronUntilIdle();
    const left = await testEnv.DB.prepare("SELECT COUNT(*) AS count FROM objects WHERE r2_key LIKE 'nar/loose-page-%'").first("count");
    const audit = await testEnv.DB.prepare("SELECT details_json FROM audit_log WHERE action = 'unclassified_expired' ORDER BY id DESC LIMIT 2").all();
    expect(left).toBe(0);
    expect(audit.results.map((row) => row.details_json)).toEqual(['{"objects":1}', '{"objects":1000}']);
  });

  it("keeps everything when the default retention exceeds the range of dates", async () => {
    const path = await uploadPath("loose-forever");
    await setUploadAge(path, 10_000);
    await runCron({ ...testEnv, DEFAULT_RETENTION_DAYS: "1000000000" });
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status != 'completed'").first("count")).toBe(0);
    expect(await objectExists(path.nar)).toEqual(KEPT);
  });

  it("reclaims old members that a new declaration left out", async () => {
    const [kept, dropped] = [await uploadPath("redeclare-kept"), await uploadPath("redeclare-dropped")];
    await register("redeclare", "1", [kept, dropped]);
    await setUploadAge(kept, 30);
    await setUploadAge(dropped, 30);
    await register("redeclare", "1", [kept]);
    await runCronUntilIdle();
    expect([await objectExists(kept.nar), await objectExists(dropped.nar)]).toEqual([KEPT, GONE]);
  });

  it("reports a manual run through its job", async () => {
    await publish("manual", "old", { ageDays: 8 });
    const started = await api("POST", "/api/admin/gc");
    expect(started.status).toBe(202);
    expect(await versionNames("manual")).toEqual([]);
    expect((await api("GET", `/api/admin/jobs/${started.body.jobId}`)).body.status).toBe("completed");
  });

  it("continues past a full page of versions", async () => {
    const path = await uploadPath("gc-many");
    await register("many", "seed", [path]);
    await testEnv.DB.prepare(
      `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 250)
       INSERT INTO artifact_versions (version_id, package_name, version_name, registered_at, updated_at)
       SELECT 'many-' || i, 'many', 'v' || i, ?1, ?1 FROM s`,
    ).bind(daysAgo(30)).run();
    await runCronUntilIdle();
    expect(await versionNames("many")).toEqual(["seed"]);
    expect(await objectExists(path.nar)).toEqual(KEPT);
  });
});
