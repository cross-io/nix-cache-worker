import type { Bindings } from "../env";
import { dropExpiredVersions, markUnclassifiedObjects } from "./gc";
import { claimJob, setJobStatus, type JobRow } from "./jobs";
import { purgeDeletingObjects } from "./purge";

/**
 * Runs jobs until none is left or one fails. Jobs run one at a time across all
 * invocations: if another invocation is running one, it also picks up the rest.
 */
export async function runJobs(env: Bindings): Promise<void> {
  for (let job = await claimJob(env); job; job = await claimJob(env)) {
    if (!await runJob(env, job)) return;
  }
}

async function runJob(env: Bindings, job: JobRow): Promise<boolean> {
  try {
    // A deletion job has already dropped its version, so only the purge is left.
    if (job.type === "gc") {
      await dropExpiredVersions(env);
      await markUnclassifiedObjects(env);
    }
    await purgeDeletingObjects(env);
    await setJobStatus(env, job.id, "completed");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: "job_error", jobId: job.id, message }));
    await setJobStatus(env, job.id, "failed", message);
    return false;
  }
}
