import type { StandardSchemaV1 } from "#shared/standard-schema.js";

import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import {
  compileBoundedRegex,
  testBoundedRegex,
  type CompiledRegex,
  type RegexBudget,
} from "#tools/json-schema-regex.js";
import {
  followRefs,
  isResourceId,
  rawSchemaId,
  resolveLocalRefWithResource,
  SUBSCHEMA_KEYWORDS,
  SUBSCHEMA_LIST_KEYWORDS,
  SUBSCHEMA_MAP_KEYWORDS,
} from "#tools/json-schema-refs.js";

const JSON_TYPES = /*#__PURE__*/ new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);
const MAX_DEPTH = 64;
const MAX_ISSUES = 32;
const BUDGET_ERROR = "Schema validation exceeded maximum complexity budget.";
const DEPTH_ERROR = `Value exceeds maximum validation depth (${MAX_DEPTH}).`;
const INVALID_PATTERN = "invalid pattern";
const UNSUPPORTED_PATTERN = "unsupported pattern";

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function hasDuplicateItems(value: readonly unknown[]): boolean {
  let primitives: Set<unknown> | undefined;
  let complex: unknown[] | undefined;
  for (const item of value) {
    if (item === null || typeof item !== "object") {
      const key = Object.is(item, -0) ? 0 : item;
      primitives ??= new Set();
      if (primitives.has(key)) return true;
      primitives.add(key);
    } else {
      if (complex?.some((prev) => jsonEqual(item, prev))) return true;
      (complex ??= []).push(item);
    }
  }
  return false;
}
const isArr = Array.isArray;
const hasOwn = Object.hasOwn;
const stringify = JSON.stringify;
const isNum = (v: unknown): v is number => typeof v === "number";
const isStr = (v: unknown): v is string => typeof v === "string";

type CachedPattern = CompiledRegex | "unsupported";

export class JsonSchemaValidationLimitError extends Error {}

export function createJsonSchemaValidator(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
  options?: {
    readonly applyDefaults?: boolean;
    readonly failClosed?: boolean;
    readonly throwOnLimit?: boolean;
  },
): (value: unknown) => StandardSchemaV1.Result<unknown> {
  const { applyDefaults: fill = true, failClosed = false, throwOnLimit = false } = options ?? {};
  const compiledPatterns = new Map<string, CachedPattern>();
  let schemaChecked = false;
  let schemaError: string | null = null;
  let warned = false;
  const warnOnce = (reason: string): void => {
    if (!warned) {
      warned = true;
      console.warn(
        `[eve] Tool schema cannot validate values locally; passing them through unvalidated: ${reason}`,
      );
    }
  };
  const passThrough = (value: unknown, reason: string) => {
    warnOnce(reason);
    return { value };
  };

  const failSchema = (value: unknown, reason: string) =>
    failClosed ? { issues: [{ message: reason }] } : passThrough(value, reason);

  return (value) => {
    if (!schemaChecked) {
      schemaChecked = true;
      schemaError = validateSchema(schema, schema, new Set(), compiledPatterns) ?? null;
    }
    if (schemaError !== null) return failSchema(value, schemaError);
    if (value === undefined) return { issues: [{ message: "Expected a JSON value." }] };

    let issues: StandardSchemaV1.Issue[];
    try {
      issues = validateRoot(schema, value, compiledPatterns, throwOnLimit, failClosed, warnOnce);
    } catch (error) {
      if (throwOnLimit && error instanceof JsonSchemaValidationLimitError) throw error;
      return failSchema(value, toErrorMessage(error));
    }
    if (issues.length > 0) return { issues };

    const output = fill ? applyDefaults(schema, schema, value) : value;
    const message = check?.(output);
    return message === undefined ? { value: output } : { issues: [{ message }] };
  };
}

function schemaResourceOf(schema: Record<string, unknown>, current: JsonObject): JsonObject {
  return isResourceId(rawSchemaId(schema)) ? (schema as JsonObject) : current;
}

function validateSchema(
  root: JsonObject,
  schema: unknown,
  seen: Set<object>,
  compiledPatterns: Map<string, CachedPattern>,
  resource: JsonObject = root,
): string | undefined {
  if (typeof schema === "boolean") return undefined;
  if (!isObject(schema)) return "invalid subschema";
  if (seen.has(schema)) return undefined;
  seen.add(schema);

  const activeResource = schemaResourceOf(schema, resource);
  const { $ref: ref, enum: values, pattern, required, type } = schema;
  if (ref !== undefined && resolveLocalRefWithResource(root, ref, activeResource) === undefined) {
    return "unresolvable $ref";
  }
  if (type !== undefined && !(isArr(type) ? type.every(isJsonType) : isJsonType(type))) {
    return "unsupported type";
  }
  if (values !== undefined && !isArr(values)) return "invalid enum";
  if (required !== undefined && !isStringArray(required)) return "invalid required";
  if (pattern !== undefined && getCompiledPattern(pattern, compiledPatterns) === INVALID_PATTERN) {
    return INVALID_PATTERN;
  }

  const checkSub = (sub: unknown): string | undefined =>
    validateSchema(root, sub, seen, compiledPatterns, activeResource);
  const checkList = (list: readonly unknown[]): string | undefined => {
    for (const sub of list) {
      const err = checkSub(sub);
      if (err !== undefined) return err;
    }
    return undefined;
  };
  for (const key of SUBSCHEMA_KEYWORDS) {
    if (key in schema) {
      const err = checkSub(schema[key]);
      if (err !== undefined) return err;
    }
  }
  if (schema.items !== undefined) {
    const err = checkList(isArr(schema.items) ? schema.items : [schema.items]);
    if (err !== undefined) return err;
  }
  for (const key of SUBSCHEMA_LIST_KEYWORDS) {
    const list = schema[key];
    if (list === undefined) continue;
    if (!isArr(list)) return `invalid ${key}`;
    const err = checkList(list);
    if (err !== undefined) return err;
  }
  for (const key of SUBSCHEMA_MAP_KEYWORDS) {
    const map = schema[key];
    if (map === undefined) continue;
    if (!isObject(map)) return `invalid ${key}`;
    for (const [k, sub] of Object.entries(map)) {
      if (
        key === "patternProperties" &&
        getCompiledPattern(k, compiledPatterns) === INVALID_PATTERN
      ) {
        return INVALID_PATTERN;
      }
      if (key === "dependencies" && isArr(sub)) {
        if (!isStringArray(sub)) return "invalid dependencies";
        continue;
      }
      const err = checkSub(sub);
      if (err !== undefined) return err;
    }
  }
  if (
    schema.dependentRequired !== undefined &&
    (!isObject(schema.dependentRequired) ||
      !Object.values(schema.dependentRequired).every(isStringArray))
  ) {
    return "invalid dependentRequired";
  }
  return undefined;
}

function isJsonType(value: unknown): boolean {
  return isStr(value) && JSON_TYPES.has(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return isArr(value) && value.every(isStr);
}

function getCompiledPattern(
  value: unknown,
  compiledPatterns: Map<string, CachedPattern>,
): CachedPattern | typeof INVALID_PATTERN {
  if (!isStr(value)) return INVALID_PATTERN;
  const existing = compiledPatterns.get(value);
  if (existing !== undefined) return existing;
  const result = compileBoundedRegex(value);
  if (result === "invalid") return INVALID_PATTERN;
  compiledPatterns.set(value, result);
  return result;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (isArr(a)) {
    if (!isArr(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const k of keys) if (!hasOwn(b, k) || !jsonEqual(a[k], b[k])) return false;
    return true;
  }
  return false;
}

function matchesType(type: unknown, value: unknown): boolean {
  if (isArr(type)) return type.some((entry) => matchesType(entry, value));
  if (type === "null") return value === null;
  if (type === "array") return isArr(value);
  if (type === "object") return isObject(value);
  if (type === "integer") return isNum(value) && Number.isInteger(value);
  if (type === "number") return isNum(value) && Number.isFinite(value);
  return typeof value === type;
}

function validateRoot(
  root: JsonObject,
  rootValue: unknown,
  compiledPatterns: Map<string, CachedPattern>,
  throwOnLimit = false,
  failClosed = false,
  warnOnce?: (reason: string) => void,
): StandardSchemaV1.Issue[] {
  const push = (out: StandardSchemaV1.Issue[], path: readonly string[], message: string): void => {
    if (out.length >= MAX_ISSUES) return;
    out.push(path.length === 0 ? { message } : { message, path: [...path] });
  };

  const checkBounds = (
    actual: number,
    min: unknown,
    max: unknown,
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
  ): void => {
    if (isNum(min) && actual < min) push(out, path, `Expected >= ${min}.`);
    if (isNum(max) && actual > max) push(out, path, `Expected <= ${max}.`);
  };

  let truncatedPath: readonly string[] | undefined;
  let probeDepth = 0;

  const probe = (
    schema: unknown,
    value: unknown,
    path: readonly string[],
    depth: number,
    resource: JsonObject,
    evaluated?: Set<number | string>,
    collected?: StandardSchemaV1.Issue[],
  ): boolean => {
    if (stopReason !== undefined) return false;
    const out: StandardSchemaV1.Issue[] = [];
    const child = evaluated && new Set<number | string>();
    probeDepth += 1;
    visit(schema, value, path, out, depth, child, resource);
    probeDepth -= 1;
    if (stopReason !== undefined || out.length > 0) {
      if (collected !== undefined && collected.length === 0) {
        for (const issue of out) if (collected.length < MAX_ISSUES) collected.push(issue);
      }
      return false;
    }
    if (child !== undefined && evaluated !== undefined) {
      for (const entry of child) evaluated.add(entry);
    }
    return true;
  };

  const checkRequired = (
    obj: Record<string, unknown>,
    reqs: readonly unknown[],
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
  ): void => {
    for (const key of reqs) {
      if (isStr(key) && !hasOwn(obj, key)) {
        push(out, path, `Instance does not have required property ${stringify(key)}.`);
      }
    }
  };

  const checkExtra = (
    sub: unknown,
    obj: Record<string, unknown>,
    skip: ReadonlySet<number | string>,
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
    depth: number,
    resource: JsonObject,
    evaluated?: Set<number | string>,
  ): void => {
    for (const key of Object.keys(obj)) {
      if (stopReason !== undefined || out.length >= MAX_ISSUES) return;
      if (skip.has(key)) continue;
      evaluated?.add(key);
      if (sub === false) push(out, path, `Unrecognized key: ${stringify(key)}`);
      else visit(sub, obj[key], [...path, key], out, depth + 1, undefined, resource);
    }
  };

  const MAX_BRANCH_VISITS = 4_096;
  const MAX_TOTAL_VISITS = 100_000;
  let visits = 0;
  let branchVisits = 0;
  let stopReason: string | undefined;
  const regexBudget: RegexBudget = [0];

  const hitLimit = (
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
    message: string,
  ): void => {
    if (throwOnLimit) throw new JsonSchemaValidationLimitError(message);
    truncatedPath ??= path;
    push(out, path, message);
  };

  const exceedBudget = (path: readonly string[], out: StandardSchemaV1.Issue[]): void => {
    stopReason ??= BUDGET_ERROR;
    hitLimit(path, out, BUDGET_ERROR);
  };

  const matchPattern = (
    source: string,
    text: string,
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
    strict: boolean,
  ): boolean | undefined => {
    const compiled = getCompiledPattern(source, compiledPatterns);
    if (compiled === INVALID_PATTERN) throw new Error(compiled);
    if (compiled === "unsupported") {
      if (failClosed) {
        stopReason ??= UNSUPPORTED_PATTERN;
        truncatedPath ??= path;
        push(out, path, UNSUPPORTED_PATTERN);
        return undefined;
      }
      if (strict) throw new Error(UNSUPPORTED_PATTERN);
      warnOnce?.(UNSUPPORTED_PATTERN);
      return true;
    }
    const ok = testBoundedRegex(compiled, text, regexBudget);
    if (ok === undefined) exceedBudget(path, out);
    return ok;
  };

  const visit = (
    rawSchema: unknown,
    value: unknown,
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
    depth: number,
    parentEval?: Set<number | string>,
    resource: JsonObject = root,
    fromBranch = false,
  ): void => {
    if (stopReason !== undefined || out.length >= MAX_ISSUES) return;
    visits += 1;
    if (fromBranch) branchVisits += 1;
    if (branchVisits > MAX_BRANCH_VISITS || visits > MAX_TOTAL_VISITS) {
      exceedBudget(path, out);
      return;
    }
    if (isNum(value) && !Number.isFinite(value)) {
      push(out, path, "Expected a finite number.");
      return;
    }
    if (depth > MAX_DEPTH) {
      hitLimit(path, out, DEPTH_ERROR);
      return;
    }
    const seen = new Set<object>();
    let current: unknown = rawSchema;
    while (current !== undefined) {
      if (typeof current === "boolean") {
        if (!current) push(out, path, "Disallowed value.");
        return;
      }
      if (!isObject(current) || seen.has(current)) return;
      seen.add(current);
      resource = schemaResourceOf(current, resource);
      const { unevaluatedItems, unevaluatedProperties } = current;
      const evaluated =
        parentEval !== undefined ||
        unevaluatedProperties !== undefined ||
        unevaluatedItems !== undefined
          ? new Set<number | string>()
          : undefined;
      const visitChild = (sub: unknown, childVal: unknown, key: number | string): void =>
        visit(sub, childVal, [...path, String(key)], out, depth + 1, undefined, resource);
      const visitSame = (sub: unknown): void =>
        visit(sub, value, path, out, depth + 1, evaluated, resource);
      const subProbe = (
        sub: unknown,
        ev?: Set<number | string>,
        col?: StandardSchemaV1.Issue[],
      ): boolean => probe(sub, value, path, depth + 1, resource, ev, col);
      const checkUnion = (branches: readonly unknown[], exactOne: boolean): void => {
        let count = 0;
        const branchIssues: StandardSchemaV1.Issue[] = [];
        for (const sub of branches) {
          if (stopReason !== undefined) return;
          if (subProbe(sub, evaluated, branchIssues)) count += 1;
        }
        if (stopReason !== undefined) return;
        if (exactOne ? count !== 1 : count === 0) {
          if (count === 0 && branchIssues.length > 0) {
            for (const issue of branchIssues) if (out.length < MAX_ISSUES) out.push(issue);
          } else {
            push(out, path, exactOne ? "Must match exactly one schema." : "No matching schema.");
          }
        }
      };

      if (current.type !== undefined && !matchesType(current.type, value)) {
        const actual = value === null ? "null" : isArr(value) ? "array" : typeof value;
        const expected = isArr(current.type)
          ? current.type.map((entry) => stringify(entry)).join(" or ")
          : stringify(current.type);
        push(out, path, `Instance type "${actual}" is invalid. Expected ${expected}.`);
      } else {
        if ("const" in current && !jsonEqual(value, current.const)) {
          push(out, path, `Expected ${stringify(current.const)}.`);
        }
        if (isArr(current.enum) && !current.enum.some((entry) => jsonEqual(value, entry))) {
          push(out, path, "Invalid enum value.");
        }
        if (isNum(value)) {
          const {
            exclusiveMaximum: exMax,
            exclusiveMinimum: exMin,
            maximum: max,
            minimum: min,
            multipleOf: mul,
          } = current;
          if (isNum(min) && (exMin === true ? value <= min : value < min)) {
            push(out, path, `Expected >= ${min}.`);
          }
          if (isNum(max) && (exMax === true ? value >= max : value > max)) {
            push(out, path, `Expected <= ${max}.`);
          }
          if (isNum(exMin) && value <= exMin) push(out, path, `Expected > ${exMin}.`);
          if (isNum(exMax) && value >= exMax) push(out, path, `Expected < ${exMax}.`);
          if (
            isNum(mul) &&
            mul > 0 &&
            !(Number.isInteger(mul)
              ? value % mul === 0
              : Math.abs(value / mul - Math.round(value / mul)) <= 1e-9)
          ) {
            push(out, path, `Expected multiple of ${mul}.`);
          }
        }
        if (isStr(value)) {
          if (isNum(current.minLength) || isNum(current.maxLength)) {
            checkBounds(codePointLength(value), current.minLength, current.maxLength, path, out);
          }
          if (
            isStr(current.pattern) &&
            matchPattern(current.pattern, value, path, out, probeDepth > 0) === false
          ) {
            push(out, path, `Invalid pattern.`);
          }
        }
        if (isArr(value)) {
          const { items, prefixItems } = current;
          checkBounds(value.length, current.minItems, current.maxItems, path, out);
          if (current.uniqueItems === true && hasDuplicateItems(value)) {
            push(out, path, "Items must be unique.");
          }
          const hasPrefix = isArr(prefixItems);
          const tuple = hasPrefix ? prefixItems : isArr(items) ? items : undefined;
          const rest = hasPrefix
            ? isArr(items)
              ? undefined
              : items
            : isArr(items)
              ? current.additionalItems
              : items;
          const tupleLen = tuple?.length ?? 0;
          for (let i = 0; i < value.length; i += 1) {
            const sub = i < tupleLen ? tuple![i] : rest;
            if (sub === undefined) break;
            evaluated?.add(i);
            visitChild(sub, value[i], i);
          }
          if (current.contains !== undefined) {
            let matches = 0;
            for (let i = 0; i < value.length; i += 1) {
              if (stopReason !== undefined) return;
              if (probe(current.contains, value[i], [...path, String(i)], depth + 1, resource)) {
                matches += 1;
                evaluated?.add(i);
              }
            }
            if (stopReason !== undefined) return;
            checkBounds(
              matches,
              isNum(current.minContains) ? current.minContains : 1,
              current.maxContains,
              path,
              out,
            );
          }
        }
        if (isObject(value)) {
          const { additionalProperties, patternProperties, properties, propertyNames, required } =
            current;
          const keys = Object.keys(value);
          checkBounds(keys.length, current.minProperties, current.maxProperties, path, out);
          if (isArr(required)) checkRequired(value, required, path, out);
          const props = isObject(properties) ? properties : undefined;
          const patternEntries = isObject(patternProperties)
            ? Object.entries(patternProperties)
            : undefined;
          const matched = new Set<string>();
          const visitProp = (sub: unknown, key: string): void => {
            matched.add(key);
            evaluated?.add(key);
            visitChild(sub, value[key], key);
          };
          for (const key of keys) {
            if (stopReason !== undefined || out.length >= MAX_ISSUES) break;
            if (propertyNames !== undefined) visitChild(propertyNames, key, key);
            if (props !== undefined && hasOwn(props, key)) visitProp(props[key], key);
            if (patternEntries !== undefined) {
              for (const [source, sub] of patternEntries) {
                if (stopReason !== undefined || out.length >= MAX_ISSUES) break;
                const ok = matchPattern(source, key, path, out, true);
                if (ok === undefined) break;
                if (ok) visitProp(sub, key);
              }
            }
          }
          if (stopReason !== undefined) return;
          if (additionalProperties !== undefined) {
            checkExtra(additionalProperties, value, matched, path, out, depth, resource, evaluated);
          }
          for (const depMap of [
            current.dependencies,
            current.dependentRequired,
            current.dependentSchemas,
          ]) {
            if (!isObject(depMap)) continue;
            for (const [key, dep] of Object.entries(depMap)) {
              if (stopReason !== undefined) return;
              if (!hasOwn(value, key)) continue;
              if (isArr(dep)) checkRequired(value, dep, path, out);
              else visitSame(dep);
            }
          }
        }
        if (isArr(current.allOf)) {
          for (const sub of current.allOf) visitSame(sub);
        }
        if (isArr(current.anyOf)) checkUnion(current.anyOf, false);
        if (isArr(current.oneOf)) checkUnion(current.oneOf, true);
        if (current.not !== undefined && subProbe(current.not)) {
          push(out, path, "Disallowed schema.");
        }
        if (current.if !== undefined) {
          const matched = subProbe(current.if, evaluated);
          if (stopReason !== undefined) return;
          const branch = matched ? current.then : current.else;
          if (branch !== undefined) visitSame(branch);
        }
      }

      if (stopReason !== undefined) return;
      const resolved = isStr(current.$ref)
        ? resolveLocalRefWithResource(root, current.$ref, resource)
        : undefined;
      if (evaluated !== undefined) {
        if (resolved !== undefined) {
          visit(resolved.node, value, path, out, depth + 1, evaluated, resolved.resource);
        }
        if (isArr(value) && unevaluatedItems !== undefined) {
          for (let i = 0; i < value.length; i += 1) {
            if (stopReason !== undefined) return;
            if (evaluated.has(i)) continue;
            evaluated.add(i);
            visitChild(unevaluatedItems, value[i], i);
          }
        }
        if (isObject(value) && unevaluatedProperties !== undefined) {
          checkExtra(
            unevaluatedProperties,
            value,
            evaluated,
            path,
            out,
            depth,
            resource,
            evaluated,
          );
        }
        if (parentEval !== undefined) {
          for (const entry of evaluated) parentEval.add(entry);
        }
        if (resolved !== undefined) return;
      }
      if (resolved !== undefined) {
        resource = resolved.resource;
        current = resolved.node;
      } else {
        current = undefined;
      }
    }
  };

  const issues: StandardSchemaV1.Issue[] = [];
  visit(root, rootValue, [], issues, 0);
  if (stopReason !== undefined) {
    if (!issues.some((i) => i.message === stopReason))
      push(issues, truncatedPath ?? [], stopReason);
  } else if (truncatedPath !== undefined && issues.length === 0) {
    push(issues, truncatedPath, DEPTH_ERROR);
  }
  return issues;
}

function applyDefaults(root: JsonObject, schema: unknown, value: unknown): unknown {
  let result = value;
  for (const node of followRefs(root, schema)) {
    const { items, properties } = node;
    if (isObject(result) && isObject(properties)) {
      let updated = result;
      for (const [key, property] of Object.entries(properties)) {
        const current = hasOwn(result, key) ? result[key] : undefined;
        let next = current;
        if (current === undefined) {
          for (const propNode of followRefs(root, property)) {
            if ("default" in propNode) {
              next = structuredClone(propNode.default);
              break;
            }
          }
        } else {
          next = applyDefaults(root, property, current);
        }
        if (next === current) continue;
        if (updated === result) updated = { ...result };
        Object.defineProperty(updated, key, {
          configurable: true,
          enumerable: true,
          value: next,
          writable: true,
        });
      }
      result = updated;
    } else if (isArr(result) && isObject(items)) {
      const list: unknown[] = result;
      const next = list.map((item) => applyDefaults(root, items, item));
      if (next.some((item, index) => item !== list[index])) result = next;
    }
  }
  return result;
}
