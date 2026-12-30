import { parseTags, type VersionRow } from "../storage/db";

export const RETENTION_BASE_FIELDS = ["pkg_name", "pkg_version", "pkg_tags"] as const;
export const RETENTION_OPERATORS = ["equals", "starts_with", "ends_with", "contains"] as const;

export type RetentionBaseField = typeof RETENTION_BASE_FIELDS[number];
export type RetentionOperator = typeof RETENTION_OPERATORS[number];
export type RetentionField = RetentionBaseField | `pkg_tag:${string}`;

export type RetentionCondition = {
  field: RetentionField;
  operator: RetentionOperator;
  value: string;
  negate: boolean;
};

export type PolicyRow = {
  id: number;
  name: string;
  conditions_json: string;
  group_by_json: string;
  last_n: number | null;
  duration_days: number | null;
  capacity_versions: number | null;
};

/** Stored JSON that is invalid becomes null: such conditions match nothing, and such groups have no limits. */
export type Policy = {
  id: number;
  name: string;
  conditions: RetentionCondition[] | null;
  groupBy: RetentionField[] | null;
  lastN: number | null;
  durationDays: number | null;
  capacityVersions: number | null;
};

export function parsePolicy(row: PolicyRow): Policy {
  return {
    id: row.id,
    name: row.name,
    conditions: parseConditions(row.conditions_json),
    groupBy: parseGroupBy(row.group_by_json),
    lastN: row.last_n,
    durationDays: row.duration_days,
    capacityVersions: row.capacity_versions,
  };
}

export function isRetentionField(value: string): value is RetentionField {
  return RETENTION_BASE_FIELDS.includes(value as RetentionBaseField)
    || /^pkg_tag:[A-Za-z0-9._~-]{1,64}$/.test(value);
}

export function isRetentionOperator(value: string): value is RetentionOperator {
  return RETENTION_OPERATORS.includes(value as RetentionOperator);
}

function parseConditions(value: string): RetentionCondition[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const conditions: RetentionCondition[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const condition = item as Record<string, unknown>;
      if (typeof condition.field !== "string" || !isRetentionField(condition.field)) return null;
      if (typeof condition.operator !== "string" || !isRetentionOperator(condition.operator)) return null;
      if (typeof condition.value !== "string") return null;
      if (condition.negate !== undefined && typeof condition.negate !== "boolean") return null;
      conditions.push({
        field: condition.field,
        operator: condition.operator,
        value: condition.value,
        negate: condition.negate === true,
      });
    }
    return conditions;
  } catch {
    return null;
  }
}

function parseGroupBy(value: string): RetentionField[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || !isRetentionField(item))) return null;
    return parsed as RetentionField[];
  } catch {
    return null;
  }
}

function canonicalTags(tags: Record<string, string>): string {
  return Object.keys(tags).sort().map((key) => `${key}=${tags[key]}`).join(",");
}

export type FieldReader = (field: RetentionField) => string;

/** Returns a reader for the policy fields of one version. Tags are parsed only once. */
export function fieldReader(row: VersionRow): FieldReader {
  const tags = parseTags(row.tags_json);
  let allTags: string | undefined;
  return (field) => {
    if (field === "pkg_name") return row.package_name;
    if (field === "pkg_version") return row.version_name;
    if (field === "pkg_tags") return allTags ??= canonicalTags(tags);
    return tags[field.slice("pkg_tag:".length)] ?? "";
  };
}

function conditionMatches(value: string, condition: RetentionCondition): boolean {
  let matched: boolean;
  switch (condition.operator) {
    case "equals":
      matched = value === condition.value;
      break;
    case "starts_with":
      matched = value.startsWith(condition.value);
      break;
    case "ends_with":
      matched = value.endsWith(condition.value);
      break;
    case "contains":
      matched = value.includes(condition.value);
      break;
  }
  return condition.negate ? !matched : matched;
}

export function matchesPolicy(read: FieldReader, policy: Policy): boolean {
  return policy.conditions?.every((condition) => conditionMatches(read(condition.field), condition)) ?? false;
}
