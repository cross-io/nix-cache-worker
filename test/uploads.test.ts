import { describe, expect, it } from "vitest";
import { claimObjectWrite, releaseObjectWrite } from "../src/storage/r2";
import type { Bindings } from "../src/env";
import { api, runCron, setupWorker, testEnv, uploadNarObject, withFailingDelete } from "./helpers";

setupWorker();

const minutesFromNow = (minutes: number): string => new Date(Date.now() + minutes * 60_000).toISOString();

async function insertSession(id: string, status: string, expiresInMinutes: number): Promise<void> {
  await testEnv.DB.prepare(
    `INSERT INTO upload_sessions (id, r2_key, staging_key, kind, expected_size, expected_sha256, status, created_at, expires_at, updated_at)
     VALUES (?1, 'nar/' || ?1, '_nix_uploads/' || ?1, 'nar', 1, ?2, ?3, ?4, ?5, ?4)`,
  ).bind(id, "0".repeat(64), status, minutesFromNow(-90), minutesFromNow(expiresInMinutes)).run();
  await testEnv.CACHE_BUCKET.put(`_nix_uploads/${id}`, "x");
}

async function remainingSessions(): Promise<{ rows: string[]; staged: string[] }> {
  const rows = await testEnv.DB.prepare("SELECT id FROM upload_sessions ORDER BY id").all<{ id: string }>();
  const staged = await testEnv.CACHE_BUCKET.list({ prefix: "_nix_uploads/" });
  return { rows: rows.results.map((row) => row.id), staged: staged.objects.map((object) => object.key.slice("_nix_uploads/".length)) };
}

describe("upload session cleanup", () => {
  it("removes expired sessions of every status, except one that is being completed", async () => {
    for (const status of ["issued", "completed", "failed", "expired", "revoked"]) await insertSession(`old-${status}`, status, -1);
    await insertSession("current-completed", "completed", 1);
    await insertSession("current-issued", "issued", 1);
    await insertSession("old-completing", "issued", -1);
    const owner = await claimObjectWrite(testEnv, "nar/old-completing");
    await runCron();
    const current = ["current-completed", "current-issued"];
    expect(await remainingSessions()).toEqual({ rows: [...current, "old-completing"], staged: [...current, "old-completing"] });
    await releaseObjectWrite(testEnv, "nar/old-completing", owner!);
    await runCron();
    expect(await remainingSessions()).toEqual({ rows: current, staged: current });
  });

  it("removes more sessions than one page in one run", async () => {
    await testEnv.DB.prepare(
      `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 1001)
       INSERT INTO upload_sessions (id, r2_key, staging_key, kind, expected_size, expected_sha256, status, created_at, expires_at, updated_at)
       SELECT 'page-' || i, 'nar/page-' || i, '_nix_uploads/page-' || i, 'nar', 1, ?1, 'completed', ?2, ?2, ?2 FROM s`,
    ).bind("0".repeat(64), minutesFromNow(-1)).run();
    await testEnv.CACHE_BUCKET.put("_nix_uploads/page-1001", "x");
    await runCron();
    const { rows, staged } = await remainingSessions();
    expect([...rows, ...staged].filter((id) => id.startsWith("page-"))).toEqual([]);
  });

  it("keeps the sessions after an R2 failure and still runs garbage collection", async () => {
    await insertSession("retry", "failed", -1);
    await testEnv.DB.prepare("DELETE FROM jobs").run();
    await runCron(withFailingDelete((keys) => keys.some((key) => key.startsWith("_nix_uploads/"))));
    expect((await remainingSessions()).rows).toContain("retry");
    expect(await testEnv.DB.prepare("SELECT type, status FROM jobs").first()).toEqual({ type: "gc", status: "completed" });
    await runCron();
    expect((await remainingSessions()).rows).not.toContain("retry");
  });
});

describe("upload verification", () => {
  const digestOf = async (text: string): Promise<string> =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const complete = (uploadId: string, bindings?: Bindings) => api("POST", `/api/uploads/${uploadId}/complete`, undefined, "write-secret", bindings);

  /** Records the keys that the Worker reads from R2 with get(). */
  function recordReads(): { reads: string[]; bindings: Bindings } {
    const reads: string[] = [];
    const bucket = new Proxy(testEnv.CACHE_BUCKET, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property === "get") return (key: string, options?: R2GetOptions) => { reads.push(key); return target.get(key, options); };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { reads, bindings: { ...testEnv, CACHE_BUCKET: bucket } };
  }

  /** Uploads with the presigned request that the API returned, like a real client. */
  async function stage(key: string, content: string, declared = content): Promise<{ uploadId: string; stored: Response }> {
    const { body } = await api("POST", "/api/uploads", { key, size: declared.length, sha256: await digestOf(declared) }, "write-secret");
    return { uploadId: body.uploadId, stored: await fetch(body.uploadUrl, { method: "PUT", headers: body.uploadHeaders, body: content }) };
  }

  it("uses the checksum that R2 verified instead of reading the object", async () => {
    const { uploadId } = await stage("nar/verified.nar", "verified");
    const { reads, bindings } = recordReads();
    expect(await complete(uploadId, bindings)).toMatchObject({ status: 201, body: { sha256: await digestOf("verified"), size: 8, duplicate: false } });
    expect(reads).toEqual([`_nix_uploads/${uploadId}`]);
    expect((await testEnv.CACHE_BUCKET.head("nar/verified.nar"))?.checksums.toJSON().sha256).toBe(await digestOf("verified"));
    expect(await complete(uploadId, bindings)).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(reads).toHaveLength(1);
  });

  it("rejects content that differs from the declared digest", async () => {
    const refused = await stage("nar/refused.nar", "tampered", "declared");
    expect(refused.stored.status).toBe(400);
    expect((await complete(refused.uploadId)).body.error.code).toBe("upload_not_ready");
    await testEnv.CACHE_BUCKET.put(`_nix_uploads/${refused.uploadId}`, "tampered", { sha256: await digestOf("tampered") });
    expect(await complete(refused.uploadId)).toMatchObject({ status: 422, body: { error: { code: "upload_digest_mismatch" } } });
    expect(await testEnv.CACHE_BUCKET.head("nar/refused.nar")).toBeNull();
  });

  it("indexes an object whose promotion was interrupted without reading it", async () => {
    const { uploadId } = await stage("nar/interrupted.nar", "interrupted");
    await testEnv.CACHE_BUCKET.put("nar/interrupted.nar", "interrupted", { sha256: await digestOf("interrupted") });
    const { reads, bindings } = recordReads();
    expect(await complete(uploadId, bindings)).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(reads).toEqual([]);
    expect(await testEnv.DB.prepare("SELECT state, sha256 FROM objects WHERE r2_key = 'nar/interrupted.nar'").first())
      .toEqual({ state: "ready", sha256: await digestOf("interrupted") });
  });

  it("does not repeat a completion whose object was replaced or removed", async () => {
    const { uploadId } = await stage("nar/replaced.nar", "original");
    expect((await complete(uploadId)).status).toBe(201);
    await testEnv.CACHE_BUCKET.put("nar/replaced.nar", "replaced");
    expect(await complete(uploadId)).toMatchObject({ status: 409, body: { error: { code: "immutable_conflict" } } });
    await testEnv.CACHE_BUCKET.delete("nar/replaced.nar");
    expect(await complete(uploadId)).toMatchObject({ status: 503, body: { error: { code: "upload_object_missing" } } });
  });

  it("hashes an existing object that has neither an index row nor a checksum", async () => {
    await testEnv.CACHE_BUCKET.put("nar/unindexed.nar", "unindexed");
    const declare = (text: string) => digestOf(text).then((sha256) => api("POST", "/api/uploads", { key: "nar/unindexed.nar", size: 9, sha256 }, "write-secret"));
    expect((await declare("different")).status).toBe(409);
    expect(await declare("unindexed")).toMatchObject({ status: 200, body: { alreadyExists: true } });
    expect((await uploadNarObject("nar/unindexed.nar", "unindexed")).response.status).toBe(200);
  });
});
