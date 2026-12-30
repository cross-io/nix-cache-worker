import type { Bindings } from "../env";
import { AppError } from "../domain/errors";
import { now } from "../storage/db";

export type JobRow = {
  id: string;
  type: "gc" | "delete_version";
  status: "queued" | "running" | "failed" | "completed";
  target_version_id: string | null;
  cursor: number;
  attempts: number;
  payload_json: string;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

/** A job as the admin API lists it. */
export type UnfinishedJob = {
  id: string;
  type: JobRow["type"];
  status: Exclude<JobRow["status"], "completed">;
  /** Still `running`, but its invocation ended without reporting a result. */
  interrupted: boolean;
  packageName: string | null;
  versionName: string | null;
  attempts: number;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};

type NewJob = Pick<JobRow, "id" | "type"> & { actor: string; targetVersionId?: string; payload?: Record<string, unknown> };

/**
 * Jobs only run in Cron invocations, which last at most 15 minutes, and in
 * waitUntil(), which ends 30 seconds after the response. A job that was claimed
 * longer ago than this therefore no longer has an owner.
 */
const STALE_AFTER_MS = 15 * 60_000;
const UNFINISHED = "status IN ('queued', 'running', 'failed')";

function staleBefore(): string {
  return new Date(Date.now() - STALE_AFTER_MS).toISOString();
}

/** Builds the insert of a queued job. It only takes effect if the preceding statement changed a row. */
export function insertJobStatement(env: Bindings, job: NewJob, condition = "changes() = 1"): D1PreparedStatement {
  const timestamp = now();
  return env.DB.prepare(
    `INSERT INTO jobs (id, type, status, target_version_id, payload_json, created_by, created_at, updated_at)
     SELECT ?, ?, 'queued', ?, ?, ?, ?, ? WHERE ${condition}`,
  ).bind(job.id, job.type, job.targetVersionId ?? null, JSON.stringify(job.payload ?? {}), job.actor, timestamp, timestamp);
}

/** Creates a GC job, or returns the unfinished one. A failed one is queued again. */
export async function scheduleGcJob(env: Bindings, actor: string, payload: Record<string, unknown> = {}): Promise<{ id: string; status: JobRow["status"]; created: boolean }> {
  const id = crypto.randomUUID();
  const [, , active] = await env.DB.batch<Pick<JobRow, "id" | "status">>([
    env.DB.prepare("UPDATE jobs SET status = 'queued', last_error = NULL WHERE type = 'gc' AND status = 'failed'"),
    insertJobStatement(env, { id, type: "gc", actor, payload }, `NOT EXISTS (SELECT 1 FROM jobs WHERE type = 'gc' AND ${UNFINISHED})`),
    env.DB.prepare(`SELECT id, status FROM jobs WHERE type = 'gc' AND ${UNFINISHED} LIMIT 1`),
  ]);
  const job = active.results[0];
  if (!job) throw new AppError("gc_schedule_failed", "The GC job could not be scheduled", 503);
  return { ...job, created: job.id === id };
}

export async function getJob(env: Bindings, id: string): Promise<JobRow | null> {
  return env.DB.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<JobRow>();
}

/** Lists the jobs that are not completed, newest first. */
export async function listUnfinishedJobs(env: Bindings, limit: number, offset: number): Promise<{ items: UnfinishedJob[]; total: number }> {
  const [jobs, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, type, status, status = 'running' AND updated_at < ? AS interrupted,
              payload_json ->> '$.packageName' AS packageName, payload_json ->> '$.versionName' AS versionName,
              attempts, last_error AS lastError, created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt
       FROM jobs WHERE ${UNFINISHED} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
    ).bind(staleBefore(), limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM jobs WHERE ${UNFINISHED}`),
  ]);
  const items = (jobs.results as UnfinishedJob[]).map((job) => ({ ...job, interrupted: Boolean(job.interrupted) }));
  return { items, total: (count.results as { total: number }[])[0].total };
}

/**
 * Claims the next unfinished job, unless a live invocation is already running
 * one. Jobs that were started before come last and take turns, so a job that
 * keeps failing blocks no other job.
 */
export async function claimJob(env: Bindings): Promise<JobRow | null> {
  return env.DB.prepare(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, last_error = NULL, updated_at = ?
     WHERE id = (SELECT id FROM jobs WHERE ${UNFINISHED} ORDER BY attempts > 0, updated_at LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM jobs WHERE status = 'running' AND updated_at >= ?)
     RETURNING *`,
  ).bind(now(), staleBefore()).first<JobRow>();
}

export async function setJobStatus(env: Bindings, id: string, status: "completed" | "failed", lastError: string | null = null): Promise<void> {
  await env.DB.prepare("UPDATE jobs SET status = ?, last_error = ?, updated_at = ? WHERE id = ?").bind(status, lastError, now(), id).run();
}
