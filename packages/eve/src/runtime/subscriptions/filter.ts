import { canonicalJson } from "#definitions/memo-version.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SubscriptionBinding } from "#runtime/subscriptions/state.js";

export type SubscriptionFilterScalar = string | number | boolean | null;

export interface SubscriptionFilterCondition {
  readonly path: string;
  readonly eq?: SubscriptionFilterScalar;
  readonly neq?: SubscriptionFilterScalar;
  readonly in?: readonly SubscriptionFilterScalar[];
  readonly notIn?: readonly SubscriptionFilterScalar[];
  readonly exists?: boolean;
}

export interface SubscriptionFilter {
  readonly all?: readonly SubscriptionFilterCondition[];
  readonly any?: readonly SubscriptionFilterCondition[];
}

const MAX_CONDITIONS = 32;
const MAX_LIST_ITEMS = 64;
const MAX_PATH_LENGTH = 256;
const MAX_PATH_SEGMENTS = 16;
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const ARRAY_INDEX = /^(0|[1-9]\d*)$/;
const OPERATORS = ["eq", "neq", "in", "notIn", "exists"] as const;
const SCALAR_TYPES = ["string", "number", "boolean", "null"];

const CONDITION_SCHEMA: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["path"],
  properties: {
    path: { type: "string", minLength: 1, maxLength: MAX_PATH_LENGTH },
    eq: { type: SCALAR_TYPES },
    neq: { type: SCALAR_TYPES },
    in: { type: "array", minItems: 1, maxItems: MAX_LIST_ITEMS, items: { type: SCALAR_TYPES } },
    notIn: { type: "array", minItems: 1, maxItems: MAX_LIST_ITEMS, items: { type: SCALAR_TYPES } },
    exists: { type: "boolean" },
  },
};

export function subscriptionFilterJsonSchema(): JsonObject {
  const conditions = {
    type: "array",
    minItems: 1,
    maxItems: MAX_CONDITIONS,
    items: CONDITION_SCHEMA,
  };
  return {
    type: "object",
    additionalProperties: false,
    description:
      "Drops events whose data does not match before they wake this session. `all` conditions must all match and at least one `any` condition must match. A condition names a dot-separated `path` into the event's data and one or more of `eq`, `neq`, `in`, `notIn` and `exists`; a path that is missing or not a plain value never matches `eq`, `neq`, `in` or `notIn`.",
    properties: { all: conditions, any: conditions },
  };
}

function conditionError(condition: SubscriptionFilterCondition): string | undefined {
  if (condition.path.length > MAX_PATH_LENGTH)
    return `filter path is longer than ${MAX_PATH_LENGTH} characters.`;
  const segments = condition.path.split(".");
  if (segments.length > MAX_PATH_SEGMENTS)
    return `filter path "${condition.path}" has more than ${MAX_PATH_SEGMENTS} segments.`;
  if (segments.some((segment) => segment === ""))
    return `filter path "${condition.path}" has an empty segment.`;
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment)))
    return `filter path "${condition.path}" names a reserved property.`;
  if (OPERATORS.every((operator) => condition[operator] === undefined))
    return `filter condition for "${condition.path}" needs one of ${OPERATORS.join(", ")}.`;
  const scalars = [
    condition.eq,
    condition.neq,
    ...(condition.in ?? []),
    ...(condition.notIn ?? []),
  ];
  if (scalars.some((scalar) => typeof scalar === "number" && !Number.isFinite(scalar)))
    return `filter condition for "${condition.path}" has a number that is not finite.`;
  for (const list of [condition.in, condition.notIn])
    if (list !== undefined && (list.length === 0 || list.length > MAX_LIST_ITEMS))
      return `filter condition for "${condition.path}" needs 1 to ${MAX_LIST_ITEMS} values in a list.`;
  return undefined;
}

export function validateSubscriptionFilter(filter: SubscriptionFilter): string | undefined {
  const conditions = [...(filter.all ?? []), ...(filter.any ?? [])];
  if (conditions.length === 0) return "filter needs at least one condition in `all` or `any`.";
  if (conditions.length > MAX_CONDITIONS)
    return `filter has more than ${MAX_CONDITIONS} conditions.`;
  for (const condition of conditions) {
    const error = conditionError(condition);
    if (error !== undefined) return error;
  }
  return undefined;
}

function canonicalList(list: readonly SubscriptionFilterScalar[]): SubscriptionFilterScalar[] {
  const byKey = new Map(list.map((value) => [canonicalJson(value), value]));
  return [...byKey.keys()].sort().map((key) => byKey.get(key)!);
}

function canonicalCondition(condition: SubscriptionFilterCondition): SubscriptionFilterCondition {
  const canonical: {
    -readonly [K in keyof SubscriptionFilterCondition]: SubscriptionFilterCondition[K];
  } = { path: condition.path };
  if (condition.eq !== undefined) canonical.eq = condition.eq;
  if (condition.neq !== undefined) canonical.neq = condition.neq;
  if (condition.in !== undefined) canonical.in = canonicalList(condition.in);
  if (condition.notIn !== undefined) canonical.notIn = canonicalList(condition.notIn);
  if (condition.exists !== undefined) canonical.exists = condition.exists;
  return canonical;
}

function canonicalConditions(
  conditions: readonly SubscriptionFilterCondition[],
): SubscriptionFilterCondition[] {
  const byKey = new Map(
    conditions.map((condition) => {
      const canonical = canonicalCondition(condition);
      return [JSON.stringify(canonical), canonical] as const;
    }),
  );
  return [...byKey.keys()].sort().map((key) => byKey.get(key)!);
}

export function canonicalizeSubscriptionFilter(filter: SubscriptionFilter): SubscriptionFilter {
  const canonical: { all?: SubscriptionFilterCondition[]; any?: SubscriptionFilterCondition[] } =
    {};
  if (filter.all !== undefined && filter.all.length > 0)
    canonical.all = canonicalConditions(filter.all);
  if (filter.any !== undefined && filter.any.length > 0)
    canonical.any = canonicalConditions(filter.any);
  return canonical;
}

type Resolved = { readonly found: false } | { readonly found: true; readonly value: JsonValue };

function resolveFilterPath(data: JsonValue, path: string): Resolved {
  let current: JsonValue = data;
  for (const segment of path.split(".")) {
    if (Array.isArray(current)) {
      if (!ARRAY_INDEX.test(segment) || Number(segment) >= current.length) return { found: false };
      current = current[Number(segment)]!;
    } else if (current !== null && typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) return { found: false };
      current = (current as Readonly<Record<string, JsonValue>>)[segment]!;
    } else return { found: false };
  }
  return { found: true, value: current };
}

function isScalar(value: JsonValue): value is SubscriptionFilterScalar {
  return value === null || typeof value !== "object";
}

function matchesCondition(condition: SubscriptionFilterCondition, data: JsonValue): boolean {
  const resolved = resolveFilterPath(data, condition.path);
  if (condition.exists !== undefined && resolved.found !== condition.exists) return false;
  const value = resolved.found && isScalar(resolved.value) ? resolved.value : undefined;
  if (condition.eq !== undefined && value !== condition.eq) return false;
  if (condition.neq !== undefined && (value === undefined || value === condition.neq)) return false;
  if (condition.in !== undefined && (value === undefined || !condition.in.includes(value)))
    return false;
  if (condition.notIn !== undefined && (value === undefined || condition.notIn.includes(value)))
    return false;
  return true;
}

export function withSubscriptionFilter<T extends object>(
  value: T,
  filter: SubscriptionFilter | undefined,
): T & { readonly filter?: SubscriptionFilter } {
  return filter === undefined ? value : { ...value, filter };
}

export function passesSubscriptionFilter(binding: SubscriptionBinding, data: JsonValue): boolean {
  const { filter } = binding;
  if (filter === undefined) return true;
  if (binding.source.kind !== "connection") return matchesSubscriptionFilter(filter, data);
  if (!isJsonObject(data) || !("event" in data)) return true;
  const { event } = data;
  return isJsonObject(event) && matchesSubscriptionFilter(filter, event.data ?? null);
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function matchesSubscriptionFilter(filter: SubscriptionFilter, data: JsonValue): boolean {
  if (
    filter.all !== undefined &&
    !filter.all.every((condition) => matchesCondition(condition, data))
  )
    return false;
  if (
    filter.any !== undefined &&
    !filter.any.some((condition) => matchesCondition(condition, data))
  )
    return false;
  return true;
}
