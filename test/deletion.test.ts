import { describe, expect, it } from "vitest";
import type { Bindings } from "../src/env";
import { expireVersion } from "../src/jobs/deletion";
import { claimJob, scheduleGcJob, setJobStatus } from "../src/jobs/jobs";
import { purgeDeletingObjects } from "../src/jobs/purge";
import { getVersion, type VersionRow } from "../src/storage/db";
import {
  api, bearer, deleteVersion, narInfoBody, objectExists, publish, register, request, runCron, setupWorker, testEnv, uploadPath, versionNames,
} from "./helpers";

setupWorker();

const GONE = { r2: false, d1: false };
const KEPT = { r2: true, d1: true };

/** Bindings whose R2 delete() fails for the calls selected by `fails`. */
function withFailingDelete(fails: (keys: string[]) => boolean): Bindings {
  const bucket = new Proxy(testEnv.CACHE_BUCKET, {
    get(target, property) {
      if (property === "delete") {
        return async (keys: string | string[]) => {
          if (fails([keys].flat())) throw new Error("R2 is unavailable");
          await target.delete(keys);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...testEnv, CACHE_BUCKET: bucket };
}

const job = async (id: string) => (await api("GET", `/api/admin/jobs/${id}`)).body;
const putNarinfo = (path: { narinfo: string; nar: string }, name: string) => request(`/${path.narinfo}`, {
  method: "PUT", headers: bearer("write-secret"), body: narInfoBody(path.nar, `/nix/store/${name}`),
});

describe("version deletion", () => {
  it("keeps everything that another version or narinfo still needs", async () => {
    const [own, shared] = [await uploadPath("del-own"), await uploadPath("del-shared")];
    const unregistered = await uploadPath("del-unregistered", "del-own-2");
    const sameNar = await uploadPath("del-same-nar", "del-own-2");
    await register("del", "1", [own, shared, sameNar]);
    await register("del", "2", [shared]);
    const deletion = await deleteVersion("del", "1");
    expect(deletion).toMatchObject({ status: 202, body: { status: "queued", packageName: "del", versionName: "1" } });
    expect(await job(deletion.body.jobId)).toMatchObject({ status: "completed", last_error: null, cursor: 0 });
    expect([await objectExists(own.narinfo), await objectExists(own.nar), await objectExists(sameNar.narinfo)]).toEqual([GONE, GONE, GONE]);
    expect([await objectExists(shared.narinfo), await objectExists(shared.nar), await objectExists(unregistered.nar)]).toEqual([KEPT, KEPT, KEPT]);
    await deleteVersion("del", "2");
    expect([await objectExists(shared.narinfo), await objectExists(shared.nar)]).toEqual([GONE, GONE]);
  });

  it("removes a pinned version at once and forgets the pin", async () => {
    const path = await publish("forget", "1");
    await api("PUT", "/api/admin/packages/forget/versions/1/pin");
    const { versionId } = (await deleteVersion("forget", "1", withFailingDelete(() => true))).body;
    expect(await versionNames("forget")).toEqual([]);
    expect((await deleteVersion("forget", "1")).status).toBe(404);
    const audit = await testEnv.DB.prepare("SELECT actor, details_json FROM audit_log WHERE action = 'version_deleted' AND target = 'forget/1'").all<{ actor: string; details_json: string }>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0].actor).toBe("admin");
    expect(JSON.parse(audit.results[0].details_json)).toMatchObject({ versionId, reason: "test", pinned: true });

    expect((await register("forget", "1", [path])).status).toBe(424);
    expect((await putNarinfo(path, "forget-1")).response.status).toBe(409);
    await runCron();
    await publish("forget", "1");
    expect((await api("GET", "/api/admin/packages/forget/versions/1")).body).toMatchObject({ pinned: false });
  });

  it("deletes a version whose registration never finished", async () => {
    await publish("stuck", "1");
    await testEnv.DB.prepare("UPDATE artifact_versions SET state = 'registering' WHERE package_name = 'stuck'").run();
    expect((await deleteVersion("stuck", "1")).status).toBe(202);
    expect(await versionNames("stuck")).toEqual([]);
  });

  it("deletes narinfos before NARs and resumes after an R2 failure", async () => {
    const path = await publish("outage", "1");
    const { jobId } = (await deleteVersion("outage", "1", withFailingDelete((keys) => keys.includes(path.narinfo)))).body;
    expect(await job(jobId)).toMatchObject({ status: "failed", last_error: "R2 is unavailable", attempts: 1 });
    expect([await objectExists(path.narinfo), await objectExists(path.nar)]).toEqual([KEPT, KEPT]);
    await runCron(withFailingDelete((keys) => keys.includes(path.nar)));
    expect([await objectExists(path.narinfo), await objectExists(path.nar)]).toEqual([GONE, KEPT]);
    await runCron();
    expect(await job(jobId)).toMatchObject({ status: "completed", last_error: null });
    expect(await objectExists(path.nar)).toEqual(GONE);
  });

  it("runs one job at a time and takes over a dead one after 15 minutes", async () => {
    const path = await publish("dead", "1");
    const { jobId } = (await deleteVersion("dead", "1", withFailingDelete(() => true))).body;
    const claimedAgo = (minutes: number) => testEnv.DB.prepare("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - minutes * 60_000).toISOString(), jobId).run();
    await claimedAgo(14);
    await runCron();
    expect([(await job(jobId)).status, await objectExists(path.narinfo)]).toEqual(["running", KEPT]);
    await claimedAgo(16);
    await runCron();
    expect([(await job(jobId)).status, await objectExists(path.narinfo)]).toEqual(["completed", GONE]);
  });

  it("runs new jobs before it retries others, which take turns", async () => {
    const insert = (id: string, type: string, status: string, attempts: number, minutesAgo: number) => testEnv.DB.prepare(
      "INSERT INTO jobs (id, type, status, attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, 'old error', ?5, ?5)",
    ).bind(id, type, status, attempts, new Date(Date.now() - minutesAgo * 60_000).toISOString()).run();
    await insert("killed", "delete_version", "running", 3, 60);
    await insert("failed", "delete_version", "failed", 1, 40);
    await insert("gc", "gc", "failed", 1, 50);
    await insert("new", "delete_version", "queued", 0, 20);
    expect(await scheduleGcJob(testEnv, "admin")).toEqual({ id: "gc", status: "queued", created: false });
    expect(await job("gc")).toMatchObject({ status: "queued", attempts: 1, last_error: null });
    const order: (string | undefined)[] = [];
    for (let index = 0; index < 4; index += 1) {
      const claimed = await claimJob(testEnv);
      order.push(claimed?.id);
      expect(await claimJob(testEnv)).toBeNull();
      await setJobStatus(testEnv, claimed!.id, "completed");
    }
    expect(order).toEqual(["new", "killed", "gc", "failed"]);
  });

  it("drains every pending job in one scheduled run", async () => {
    const paths = [];
    for (let index = 0; index < 12; index += 1) {
      paths.push(await publish("backlog", String(index)));
      await deleteVersion("backlog", String(index), withFailingDelete(() => true));
    }
    await runCron();
    const open = await testEnv.DB.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status != 'completed'").first();
    expect(open).toEqual({ count: 0 });
    for (const path of paths) expect(await objectExists(path.nar)).toEqual(GONE);
  });

  it("purges more objects than one page and follows NARs shared across pages", async () => {
    const series = "WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1500)";
    const insert = "INSERT INTO objects (r2_key, kind, etag, size, uploaded_at, state)";
    await testEnv.DB.batch([
      testEnv.DB.prepare(`${series} ${insert} SELECT 'nar/page' || i || '.nar', 'nar', 'e', 1, '2026-01-01', 'ready' FROM s WHERE i <= 750`),
      testEnv.DB.prepare(`${series} ${insert} SELECT 'page' || printf('%05d', i) || '.narinfo', 'narinfo', 'e', 1, '2026-01-01', 'deleting' FROM s`),
      testEnv.DB.prepare(`${series} INSERT INTO narinfo_refs (narinfo_key, nar_key, created_at) SELECT 'page' || printf('%05d', i) || '.narinfo', 'nar/page' || ((i - 1) % 750 + 1) || '.nar', 'x' FROM s`),
      testEnv.DB.prepare(`${insert} VALUES ('page-live.narinfo', 'narinfo', 'e', 1, '2026-01-01', 'ready')`),
      testEnv.DB.prepare("INSERT INTO narinfo_refs (narinfo_key, nar_key, created_at) VALUES ('page-live.narinfo', 'nar/page7.nar', 'x')"),
    ]);
    await purgeDeletingObjects(testEnv);
    const left = await testEnv.DB.prepare("SELECT r2_key, state FROM objects WHERE r2_key LIKE '%page%' ORDER BY r2_key").all();
    expect(left.results).toEqual([{ r2_key: "nar/page7.nar", state: "ready" }, { r2_key: "page-live.narinfo", state: "ready" }]);
  });

  it("does not expire a version that was pinned or registered again", async () => {
    const path = await publish("changed", "1");
    await testEnv.DB.prepare("UPDATE artifact_versions SET updated_at = '2026-01-01T00:00:00.000Z' WHERE package_name = 'changed'").run();
    const evaluated = await getVersion(testEnv, "changed", "1") as VersionRow;
    await register("changed", "1", [path]);
    await expireVersion(testEnv, evaluated);
    await testEnv.DB.prepare("UPDATE artifact_versions SET pinned = 1, updated_at = ? WHERE version_id = ?").bind(evaluated.updated_at, evaluated.version_id).run();
    await expireVersion(testEnv, evaluated);
    expect([await versionNames("changed"), await objectExists(path.narinfo)]).toEqual([["1"], KEPT]);
    expect(await testEnv.DB.prepare("SELECT state FROM objects WHERE r2_key = ?").bind(path.narinfo).first()).toEqual({ state: "ready" });
  });

  it("does not index a narinfo that was deleted while it was uploaded again", async () => {
    const path = await publish("race", "1");
    const storageFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      globalThis.fetch = storageFetch;
      await deleteVersion("race", "1");
      return storageFetch(input, init);
    };
    const upload = await putNarinfo(path, "race-1");
    expect(upload.response.status).toBe(409);
    expect((await upload.response.json<{ error: { code: string } }>()).error.code).toBe("object_deleting");
    expect([await objectExists(path.narinfo), await objectExists(path.nar)]).toEqual([GONE, GONE]);
  });

  it("does not let a later reservation commit an earlier upload of the same key", async () => {
    const path = await publish("aba", "1");
    await uploadPath("aba-other", "aba-1");
    const storageFetch = globalThis.fetch;
    let later: Awaited<ReturnType<typeof putNarinfo>> | undefined;
    globalThis.fetch = async (input, init) => {
      globalThis.fetch = storageFetch;
      await deleteVersion("aba", "1");
      const stored = await storageFetch(input, init);
      later = await putNarinfo(path, "aba-1");
      return stored;
    };
    const earlier = await putNarinfo(path, "aba-1");
    expect(await later?.response.json()).toMatchObject({ error: { code: "upload_in_progress" } });
    expect(earlier.response.status).toBe(409);
    expect(await objectExists(path.narinfo)).toEqual(GONE);
    expect((await putNarinfo(path, "aba-1")).response.status).toBe(201);
  });
});
