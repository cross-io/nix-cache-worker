import type { VersionRow } from "../storage/db";
import { fieldReader, matchesPolicy, type FieldReader, type Policy } from "./policy";

export const DAY_MS = 24 * 60 * 60 * 1000;

export type Retention = {
  /** The version override, the longest matching duration, or the default. */
  days: number;
  protectedByKeepLatest: boolean;
  /** Older than the capacity of a matching group. Pins and keep-latest still win. */
  overCapacity: boolean;
};

export type EvaluatedVersion = { version: VersionRow; retention: Retention };

/**
 * Applies all policies to all versions. `versions` must be complete and sorted
 * newest first, because the position within a group is found by counting.
 */
export function evaluateRetention(versions: VersionRow[], policies: Policy[], defaultDays: number): EvaluatedVersion[] {
  const positions = new Map<string, number>();
  const nextPosition = (policy: Policy, read: FieldReader): number => {
    const group = JSON.stringify([policy.id, ...(policy.groupBy ?? []).map(read)]);
    const position = (positions.get(group) ?? 0) + 1;
    positions.set(group, position);
    return position;
  };

  return versions.map((version) => {
    const read = fieldReader(version);
    let longestDuration: number | null = null;
    let protectedByKeepLatest = false;
    let overCapacity = false;
    for (const policy of policies) {
      if (!matchesPolicy(read, policy)) continue;
      if (policy.durationDays !== null) longestDuration = Math.max(longestDuration ?? 0, policy.durationDays);
      if (!policy.groupBy || (policy.lastN === null && policy.capacityVersions === null)) continue;
      const position = nextPosition(policy, read);
      if (position <= (policy.lastN ?? 0)) protectedByKeepLatest = true;
      if (position > (policy.capacityVersions ?? Infinity)) overCapacity = true;
    }
    return { version, retention: { days: version.retention_days ?? longestDuration ?? defaultDays, protectedByKeepLatest, overCapacity } };
  });
}

export function isExpired({ version, retention }: EvaluatedVersion, currentTime: number): boolean {
  if (version.pinned || retention.protectedByKeepLatest) return false;
  return retention.overCapacity || currentTime - Date.parse(version.registered_at) >= retention.days * DAY_MS;
}
