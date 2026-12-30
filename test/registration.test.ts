import { describe, expect, it } from "vitest";
import { api, objectExists, publish, register, setAge, setupWorker, testEnv, uploadPath, versionNames } from "./helpers";

setupWorker();

const files = async (packageName: string, versionName: string): Promise<string[]> =>
  (await api("GET", `/api/admin/packages/${packageName}/versions/${versionName}`)).body.files.map((file: { key: string }) => file.key);

describe("version registration", () => {
  it("creates a version once and renews its age when it is declared again", async () => {
    const path = await publish("renew", "1", { tags: { channel: "stable" }, retentionDays: 5 });
    await setAge("renew", "1", 4);
    const again = await register("renew", "1", [path], { tags: { channel: "beta" } });
    expect(again.status).toBe(200);
    const { body } = await api("GET", "/api/admin/packages/renew/versions/1");
    expect(body).toMatchObject({ versionId: again.body.versionId, tags: { channel: "beta" }, retentionDays: null, state: "active", registeredAt: again.body.registeredAt });
    expect(Date.now() - Date.parse(body.registeredAt)).toBeLessThan(60_000);
  });

  it("treats every declaration as the complete member list", async () => {
    const [first, second, third] = [await uploadPath("set-a"), await uploadPath("set-b"), await uploadPath("set-c")];
    expect((await register("complete", "1", [first, second])).status).toBe(201);
    expect((await register("complete", "1", [second, third, third])).status).toBe(200);
    expect(await files("complete", "1")).toEqual([second.nar, third.nar, second.narinfo, third.narinfo].sort());
  });

  it("keeps the pin of an existing version", async () => {
    const path = await publish("pinned", "1");
    await api("PUT", "/api/admin/packages/pinned/versions/1/pin");
    expect((await register("pinned", "1", [path])).body.pinned).toBe(true);
  });

  it("names a missing narinfo and leaves the previous declaration untouched", async () => {
    const path = await publish("reject", "1", { tags: { channel: "stable" } });
    const before = (await api("GET", "/api/admin/packages/reject/versions/1")).body;
    const rejected = await register("reject", "1", [path, { narinfo: "absent.narinfo", nar: "" }], { tags: { channel: "changed" } });
    expect(rejected.status).toBe(424);
    expect(rejected.body.error).toMatchObject({ code: "missing_narinfo", message: expect.stringContaining("absent.narinfo") });
    const after = (await api("GET", "/api/admin/packages/reject/versions/1")).body;
    expect({ ...after, retentionRemainingSeconds: 0 }).toEqual({ ...before, retentionRemainingSeconds: 0 });
  });

  it("does not create a version for an unindexed narinfo", async () => {
    expect((await register("absent", "1", [{ narinfo: "never-uploaded.narinfo", nar: "" }])).status).toBe(424);
    expect(await versionNames("absent")).toEqual([]);
  });

  it("rejects a narinfo that is still being uploaded or already being deleted", async () => {
    const path = await uploadPath("unready");
    for (const state of ["pending", "deleting"]) {
      await testEnv.DB.prepare("UPDATE objects SET state = ? WHERE r2_key = ?").bind(state, path.narinfo).run();
      expect((await register("unready", "1", [path])).status).toBe(424);
    }
    expect(await versionNames("unready")).toEqual([]);
  });

  it("never mixes the members of concurrent registrations", async () => {
    const paths = [];
    for (let index = 0; index < 6; index += 1) paths.push(await uploadPath(`mix-${index}`));
    const sets = [paths.slice(0, 3), paths.slice(3), [paths[0], paths[5]]];
    const results = await Promise.all(sets.map((set) => register("mix", "1", set)));
    expect(results.map((result) => result.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(results.map((result) => result.body.versionId)).size).toBe(1);
    const stored = (await files("mix", "1")).filter((key) => key.endsWith(".narinfo"));
    expect(sets.map((set) => set.map((path) => path.narinfo).sort())).toContainEqual(stored);
  });

  it("requires the write role and a bounded, valid member list", async () => {
    const path = await uploadPath("role");
    expect((await api("PUT", "/api/packages/role/versions/1", { narinfoKeys: [path.narinfo] }, "read-secret")).status).toBe(403);
    for (const narinfoKeys of [undefined, [], ["../x.narinfo"], [1], Array.from({ length: 10_001 }, (_, index) => `${index}.narinfo`)]) {
      expect((await api("PUT", "/api/packages/role/versions/1", { narinfoKeys }, "write-secret")).status).toBe(422);
    }
    expect(await objectExists(path.narinfo)).toEqual({ r2: true, d1: true });
  });

  it("registers a closure larger than one query's parameter limit", async () => {
    const series = "WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1500)";
    await testEnv.DB.batch([
      testEnv.DB.prepare(`${series} INSERT INTO objects (r2_key, kind, etag, size, uploaded_at) SELECT 'nar/big' || i || '.nar', 'nar', 'e', 2, '2026-01-01T00:00:00.000Z' FROM s`),
      testEnv.DB.prepare(`${series} INSERT INTO objects (r2_key, kind, etag, size, uploaded_at) SELECT 'big' || i || '.narinfo', 'narinfo', 'e', 1, '2026-01-01T00:00:00.000Z' FROM s`),
      testEnv.DB.prepare(`${series} INSERT INTO narinfo_refs (narinfo_key, nar_key, created_at) SELECT 'big' || i || '.narinfo', 'nar/big' || i || '.nar', '2026-01-01T00:00:00.000Z' FROM s`),
    ]);
    const paths = Array.from({ length: 1500 }, (_, index) => ({ narinfo: `big${index + 1}.narinfo`, nar: "" }));
    expect((await register("big", "1", paths)).status).toBe(201);
    expect((await api("GET", "/api/admin/packages/big")).body).toMatchObject({ bytes: 4500, versions: [{ fileCount: 3000, bytes: 4500 }] });
  });
});
