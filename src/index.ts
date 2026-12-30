import type { ScheduledController, ExecutionContext } from "@cloudflare/workers-types";
import { app } from "./app";
import type { WorkerEnv } from "./env";
import { scheduleGcJob } from "./jobs/jobs";
import { runJobs } from "./jobs/runner";
import { cleanupExpiredNarinfoReservations } from "./routes/narinfo";
import { now } from "./storage/db";
import { cleanupUploadSessions } from "./storage/uploads";

async function scheduleGarbageCollection(env: WorkerEnv): Promise<void> {
  await cleanupUploadSessions(env, 100);
  await cleanupExpiredNarinfoReservations(env);
  await scheduleGcJob(env, "cron", { scheduledAt: now() });
  await runJobs(env);
}

const worker = {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: WorkerEnv, _ctx: ExecutionContext): Promise<void> {
    await scheduleGarbageCollection(env);
  },
};

export default worker;
