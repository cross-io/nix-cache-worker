import { applyD1Migrations, createExecutionContext, createScheduledController, waitOnExecutionContext, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll } from "vitest";
import { app } from "../src/app";
import type { Bindings } from "../src/env";
import worker from "../src/index";

export const testEnv = {
  ...env,
  READ_TOKEN: "read-secret",
  WRITE_TOKEN: "write-secret",
  ADMIN_TOKEN: "admin-secret",
  DEFAULT_RETENTION_DAYS: "7",
  DEFAULT_STORE_DIR: "/nix/store",
  DEFAULT_PRIORITY: "40",
  DEFAULT_WANT_MASS_QUERY: "1",
  R2_ACCOUNT_ID: "00000000000000000000000000000000",
  R2_BUCKET_NAME: "nix-cache-test",
  R2_S3_ACCESS_KEY_ID: "test-access-key",
  R2_S3_SECRET_ACCESS_KEY: "test-secret-key",
  DIRECT_DOWNLOAD_URL_TTL_SECONDS: "900",
} as Bindings;

/** Applies the real migrations and serves presigned S3 PUTs, including their checksum, from the local R2 binding. */
export function setupWorker(): void {
  const originalFetch = globalThis.fetch;
  beforeAll(async () => {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== "PUT" || !url.hostname.endsWith(".r2.cloudflarestorage.com")) return originalFetch(input, init);
      const segments = url.pathname.split("/").filter(Boolean);
      const key = segments.slice(1).map((segment) => decodeURIComponent(segment)).join("/");
      if (request.headers.get("If-None-Match") === "*" && await testEnv.CACHE_BUCKET.head(key)) {
        return new Response(null, { status: 412 });
      }
      const sha256 = Uint8Array.from(atob(request.headers.get("x-amz-checksum-sha256") ?? ""), (character) => character.charCodeAt(0));
      const stored = await testEnv.CACHE_BUCKET.put(key, await request.arrayBuffer(), { sha256 }).catch(() => null);
      return new Response(null, { status: stored ? 201 : 400 });
    };
    await applyD1Migrations(testEnv.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });
}

export async function request(path: string, init: RequestInit = {}, bindings: Bindings = testEnv): Promise<{ response: Response; waitUntil: Promise<unknown>[] }> {
  const waiters: Promise<unknown>[] = [];
  const headers = new Headers(init.headers);
  if (init.method === "PUT" && typeof init.body === "string" && !headers.has("Content-Length")) {
    headers.set("Content-Length", String(new TextEncoder().encode(init.body).byteLength));
  }
  const response = await app.fetch(new Request(`https://cache.test${path}`, { ...init, headers }), bindings, {
    waitUntil(promise: Promise<unknown>) { waiters.push(promise); },
  } as ExecutionContext);
  return { response, waitUntil: waiters };
}

export function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

/** Sends a JSON API request and settles its background work before returning. */
export async function api<T = Record<string, any>>(method: string, path: string, body?: unknown, token = "admin-secret", bindings: Bindings = testEnv): Promise<{ status: number; body: T }> {
  const result = await request(path, {
    method,
    headers: { ...bearer(token), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, bindings);
  await Promise.all(result.waitUntil);
  const text = await result.response.text();
  return { status: result.response.status, body: (text ? JSON.parse(text) : null) as T };
}

export async function uploadNarObject(key: string, body: string): Promise<{ response: Response; waitUntil: Promise<unknown>[] }> {
  const bytes = new TextEncoder().encode(body);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const issued = await request("/api/uploads", {
    method: "POST",
    headers: { ...bearer("write-secret"), "Content-Type": "application/json" },
    body: JSON.stringify({ key, size: bytes.byteLength, sha256 }),
  });
  if (issued.response.status !== 201) return issued;
  const issuedBody = await issued.response.json<Record<string, unknown>>();
  if (issuedBody.alreadyExists === true) return issued;
  const uploadId = String(issuedBody.uploadId);
  await testEnv.CACHE_BUCKET.put(`_nix_uploads/${uploadId}`, body, {
    httpMetadata: { contentType: "application/octet-stream" },
  });
  return request(`/api/uploads/${uploadId}/complete`, {
    method: "POST",
    headers: { ...bearer("write-secret"), "Content-Type": "application/json" },
  });
}

export function narInfoBody(narKey: string, storePath: string): string {
  return `StorePath: ${storePath}\nURL: /${narKey}\nCompression: none\nFileHash: sha256:0000000000000000000000000000000000000000000000000000000000000000\nFileSize: 5\nNarHash: sha256:1111111111111111111111111111111111111111111111111111111111111111\nNarSize: 5\nReferences: \n`;
}

export type CachePath = { narinfo: string; nar: string };

/** Uploads one NAR and its narinfo; `nar` may name a payload shared with other paths. */
export async function uploadPath(name: string, nar = name): Promise<CachePath> {
  const path = { narinfo: `${name}.narinfo`, nar: `nar/${nar}.nar` };
  await uploadNarObject(path.nar, nar);
  const result = await request(`/${path.narinfo}`, {
    method: "PUT",
    headers: bearer("write-secret"),
    body: narInfoBody(path.nar, `/nix/store/${name}`),
  });
  if (![201, 204].includes(result.response.status)) throw new Error(`narinfo upload failed: ${await result.response.text()}`);
  return path;
}

export function register(packageName: string, versionName: string, paths: CachePath[], options: { tags?: Record<string, string>; retentionDays?: number } = {}) {
  return api("PUT", `/api/packages/${packageName}/versions/${versionName}`, { narinfoKeys: paths.map((path) => path.narinfo), ...options }, "write-secret");
}

/** Publishes one version that owns a single path, optionally registered in the past. */
export async function publish(packageName: string, versionName: string, options: { tags?: Record<string, string>; retentionDays?: number; ageDays?: number } = {}): Promise<CachePath> {
  const path = await uploadPath(`${packageName}-${versionName}`);
  const { ageDays, ...declaration } = options;
  const result = await register(packageName, versionName, [path], declaration);
  if (result.status !== 201) throw new Error(`registration failed: ${JSON.stringify(result.body)}`);
  if (ageDays !== undefined) await setAge(packageName, versionName, ageDays);
  return path;
}

export function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

export async function setAge(packageName: string, versionName: string, days: number): Promise<void> {
  await testEnv.DB.prepare("UPDATE artifact_versions SET registered_at = ? WHERE package_name = ? AND version_name = ?")
    .bind(daysAgo(days), packageName, versionName).run();
}

/** Backdates the upload of a path's narinfo and NAR. */
export async function setUploadAge(path: CachePath, days: number): Promise<void> {
  await testEnv.DB.prepare("UPDATE objects SET uploaded_at = ? WHERE r2_key IN (?, ?)").bind(daysAgo(days), path.narinfo, path.nar).run();
}

export function deleteVersion(packageName: string, versionName: string, bindings: Bindings = testEnv) {
  return api("DELETE", `/api/admin/packages/${packageName}/versions/${versionName}`, {
    confirmPackageName: packageName, confirmVersionName: versionName, reason: "test",
  }, "admin-secret", bindings);
}

/** Returns bindings whose R2 delete() fails for the selected keys. */
export function withFailingDelete(fails: (keys: string[]) => boolean): Bindings {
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

export async function runCron(bindings: Bindings = testEnv): Promise<void> {
  const context = createExecutionContext();
  await worker.scheduled(createScheduledController(), bindings, context);
  await waitOnExecutionContext(context);
}

/** Runs the scheduled handler until every persisted job has finished. */
export async function runCronUntilIdle(): Promise<void> {
  for (let run = 0; run < 10; run += 1) {
    await runCron();
    const open = await testEnv.DB.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status != 'completed'").first<{ count: number }>();
    if (open?.count === 0) return;
  }
  throw new Error("Jobs did not finish");
}

/** Reports whether the R2 bytes and the D1 index row of a key still exist. */
export async function objectExists(key: string): Promise<{ r2: boolean; d1: boolean }> {
  const [object, row] = await Promise.all([
    testEnv.CACHE_BUCKET.head(key),
    testEnv.DB.prepare("SELECT 1 FROM objects WHERE r2_key = ?").bind(key).first(),
  ]);
  return { r2: object !== null, d1: row !== null };
}

export async function versionNames(packageName: string): Promise<string[]> {
  const { status, body } = await api("GET", `/api/admin/packages/${packageName}`);
  return status === 404 ? [] : body.versions.map((version: { versionName: string }) => version.versionName).sort();
}
