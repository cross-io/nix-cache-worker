import { describe, expect, it } from "vitest";
import { claimObjectWrite, releaseObjectWrite } from "../src/storage/r2";
import { runCron, setupWorker, testEnv, withFailingDelete } from "./helpers";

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
