import { parsePolicy, type Policy, type PolicyRow } from "../domain/policy";
import { evaluateRetention, type EvaluatedVersion } from "../domain/retention";
import type { Bindings } from "../env";
import type { VersionRow } from "./db";

export async function loadPolicies(env: Bindings): Promise<Policy[]> {
  return (await env.DB.prepare("SELECT * FROM gc_policies ORDER BY id").all<PolicyRow>()).results.map(parsePolicy);
}

/** Loads every version, newest first, together with its evaluated retention. */
export async function loadRetention(env: Bindings): Promise<EvaluatedVersion[]> {
  const [versions, policies] = await Promise.all([
    env.DB.prepare("SELECT * FROM artifact_versions ORDER BY registered_at DESC, version_id DESC").all<VersionRow>(),
    loadPolicies(env),
  ]);
  return evaluateRetention(versions.results, policies, defaultRetentionDays(env));
}

export function defaultRetentionDays(env: Bindings): number {
  const value = Number(env.DEFAULT_RETENTION_DAYS ?? "7");
  return Number.isSafeInteger(value) && value >= 0 ? value : 7;
}
