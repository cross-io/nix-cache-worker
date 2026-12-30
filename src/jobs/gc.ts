import { isExpired } from "../domain/retention";
import type { Bindings } from "../env";
import { loadRetention } from "../storage/retention";
import { expireVersion } from "./deletion";

/**
 * Drops every expired version, oldest first. That never changes the position of
 * a remaining version in its group, so an interrupted run can start over.
 */
export async function dropExpiredVersions(env: Bindings): Promise<void> {
  const currentTime = Date.now();
  const expired = (await loadRetention(env)).filter((evaluated) => isExpired(evaluated, currentTime));
  for (const { version } of expired.reverse()) await expireVersion(env, version);
}
