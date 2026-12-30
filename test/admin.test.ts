import { describe, expect, it } from "vitest";
import { api, deleteVersion, publish, register, setupWorker, testEnv, uploadPath, withFailingDelete } from "./helpers";

setupWorker();

describe("admin API", () => {
  it("summarizes the cache, including objects outside every version", async () => {
    const empty = (await api("GET", "/api/admin/overview")).body;
    expect(empty).toEqual({
      packages: 0, versions: 0, pinnedVersions: 0, cacheObjects: 0, narinfos: 0, nars: 0,
      indexedBytes: 0, unclassifiedObjects: 0, unclassifiedBytes: 0, defaultRetentionDays: 7,
    });
    const shared = await uploadPath("overview-shared");
    await register("overview", "1", [shared]);
    await register("overview", "2", [shared]);
    await api("PUT", "/api/admin/packages/overview/versions/2/pin");
    await uploadPath("overview-loose-with-shared-nar", "overview-shared");
    await uploadPath("overview-loose");
    const { body } = await api("GET", "/api/admin/overview");
    expect(body).toMatchObject({ packages: 1, versions: 2, pinnedVersions: 1, cacheObjects: 5, narinfos: 3, nars: 2, unclassifiedObjects: 3 });
    expect(body.unclassifiedBytes).toBeLessThan(body.indexedBytes);
  });

  it("counts each file of a version once and nests versions newest first", async () => {
    const first = await uploadPath("list-a");
    const second = await uploadPath("list-b", "list-a");
    await register("list", "1", [first, second, second], { tags: { channel: "stable" } });
    await publish("list", "0", { ageDays: 1 });
    const { body } = await api("GET", "/api/admin/packages?q=list");
    expect(body).toMatchObject({ total: 1, offset: 0, limit: 50 });
    expect(body.items[0]).toMatchObject({ packageName: "list", versionCount: 2, pinnedVersionCount: 0 });
    const [newest, oldest] = body.items[0].versions;
    expect([newest.versionName, oldest.versionName]).toEqual(["1", "0"]);
    expect(newest).toMatchObject({ fileCount: 3, state: "active", pinned: false, tags: { channel: "stable" } });
    const detail = (await api("GET", "/api/admin/packages/list/versions/1")).body;
    expect(detail.files).toHaveLength(3);
    expect(detail.bytes).toBe(detail.files.reduce((sum: number, file: { size: number }) => sum + file.size, 0));
    expect(newest.bytes).toBe(detail.bytes);
    expect(body.items[0].bytes).toBe(newest.bytes + oldest.bytes);
    await register("list", "1", [first], { tags: { channel: "stable" } });
    const [reduced] = (await api("GET", "/api/admin/packages/list")).body.versions;
    expect(reduced).toMatchObject({ versionName: "1", fileCount: 2 });
    expect(reduced.bytes).toBeLessThan(newest.bytes);
  });

  it("explains retention with the same rules as GC", async () => {
    for (const [version, age] of [["1", 9], ["2", 8], ["3", 3], ["4", 2], ["5", 1]] as const) await publish("explain", version, { ageDays: age });
    const policy = await api("POST", "/api/admin/policies", {
      name: "explain-capacity", conditions: [{ field: "pkg_name", operator: "equals", value: "explain" }], groupBy: ["pkg_name"], capacityVersions: 4,
    });
    const versions = (await api("GET", "/api/admin/packages/explain")).body.versions;
    const pick = (name: string) => versions.find((version: { versionName: string }) => version.versionName === name);
    expect(pick("5")).toMatchObject({ protectedByKeepLatest: true, capacityExceeded: false, retentionState: "persistent", retentionRemainingDays: null, retentionRemainingSeconds: null });
    expect(pick("2")).toMatchObject({ protectedByKeepLatest: false, capacityExceeded: false, effectiveRetentionDays: 7, retentionState: "7 days", retentionRemainingDays: 0 });
    expect(pick("2").retentionRemainingSeconds).toBeLessThan(0);
    expect(pick("1")).toMatchObject({ protectedByKeepLatest: false, capacityExceeded: true });
    expect((await api("GET", "/api/admin/packages/explain/versions/1")).body.capacityExceeded).toBe(true);
    await api("DELETE", `/api/admin/policies/${policy.body.id}`);
  });

  it("rejects a policy name that is already taken", async () => {
    const taken = (await api("POST", "/api/admin/policies", { name: "taken", durationDays: 1 })).body;
    const other = (await api("POST", "/api/admin/policies", { name: "other", durationDays: 2 })).body;
    const conflict = { status: 409, body: { error: { code: "policy_name_conflict" } } };
    expect(await api("POST", "/api/admin/policies", { name: "taken", durationDays: 3 })).toMatchObject(conflict);
    expect(await api("PUT", `/api/admin/policies/${other.id}`, { name: "taken", durationDays: 3 })).toMatchObject(conflict);
    const { items } = (await api("GET", "/api/admin/policies")).body;
    expect(items.filter(({ id }: { id: number }) => id === taken.id || id === other.id)).toEqual([taken, other]);
    expect((await api("PUT", `/api/admin/policies/${other.id}`, { name: "other", durationDays: 4 })).status).toBe(200);
    expect((await api("PUT", "/api/admin/policies/999999", { name: "taken", durationDays: 4 })).status).toBe(404);
    for (const { id } of [taken, other]) await api("DELETE", `/api/admin/policies/${id}`);
  });

  it("lists unfinished jobs with the reason of a failure", async () => {
    expect((await api("GET", "/api/admin/jobs")).body).toEqual({ items: [], total: 0, offset: 0, limit: 50 });
    await publish("jobs", "1");
    const { jobId } = (await deleteVersion("jobs", "1", withFailingDelete(() => true))).body;
    const [failed] = (await api("GET", "/api/admin/jobs")).body.items;
    expect(failed).toEqual({
      id: jobId, type: "delete_version", status: "failed", interrupted: false, packageName: "jobs", versionName: "1",
      attempts: 1, lastError: "R2 is unavailable", createdBy: "admin", createdAt: expect.any(String), updatedAt: expect.any(String),
    });

    await testEnv.DB.batch([["fresh", "running", 14], ["dead", "running", 16], ["done", "completed", 0]].map(([id, status, minutes]) =>
      testEnv.DB.prepare("INSERT INTO jobs (id, type, status, created_by, created_at, updated_at) VALUES (?, 'gc', ?, 'cron', ?3, ?3)")
        .bind(id, status, new Date(Date.now() - Number(minutes) * 60_000).toISOString())));
    const { items, total } = (await api("GET", "/api/admin/jobs")).body;
    expect([total, ...items.map((job: { id: string; interrupted: boolean }) => [job.id, job.interrupted])])
      .toEqual([3, [jobId, false], ["fresh", false], ["dead", true]]);
    expect(items[1]).toMatchObject({ type: "gc", packageName: null, versionName: null, lastError: null, createdBy: "cron" });
    expect((await api("GET", "/api/admin/jobs?limit=1&offset=1")).body).toMatchObject({ items: [{ id: "fresh" }], total: 3, offset: 1, limit: 1 });
    expect((await api("GET", "/api/admin/jobs", undefined, "write-secret")).status).toBe(403);

    await testEnv.DB.prepare("DELETE FROM jobs WHERE type = 'gc'").run();
    await api("POST", "/api/admin/gc");
    expect((await api("GET", "/api/admin/jobs")).body.total).toBe(0);
  });

  it("searches names and tags literally and pages by package", async () => {
    await publish("search-alpha", "1", { tags: { system: "x86_64-linux" } });
    await publish("search-beta", "1", { tags: { system: "aarch64_linux" } });
    await publish("search-gamma", "rc-9");
    const names = async (query: string) => (await api("GET", `/api/admin/packages?${query}`)).body.items.map((item: { packageName: string }) => item.packageName);
    expect(await names("q=SEARCH-A")).toEqual(["search-alpha"]);
    expect(await names("q=rc-9")).toEqual(["search-gamma"]);
    expect(await names("q=x86_64")).toEqual(["search-alpha"]);
    expect(await names("q=h64_l")).toEqual(["search-beta"]);
    expect(await names("q=search-%25")).toEqual([]);
    expect(await names("q=search-&limit=1&offset=1")).toEqual(["search-beta"]);
    expect((await api("GET", "/api/admin/packages?q=search-&limit=1")).body).toMatchObject({ total: 3, limit: 1, offset: 0 });
  });
});
