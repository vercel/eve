import type { StandardSchemaV1 } from "#shared/standard-schema.js";

import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import {
  compileBoundedRegex,
  MAX_COMPILED_PATTERNS,
  testBoundedRegex,
  type CompiledRegex,
  type RegexBudget,
  type RegexCompileBudget,
} from "#tools/json-schema-regex.js";
import {
  followRefsWithResource,
  resolveDynamicRefWithResource,
  resolveLocalRefWithResource,
  schemaResourceOf,
  SUBSCHEMA_KEYWORDS,
  SUBSCHEMA_LIST_KEYWORDS,
  SUBSCHEMA_MAP_KEYWORDS,
} from "#tools/json-schema-refs.js";

const JSON_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);
const MAX_DEPTH = 64;
const MAX_FRAME_DEPTH = 256;
const MAX_ISSUES = 32;
const BUDGET_ERROR = "Schema validation exceeded maximum complexity budget.";
const DEPTH_ERROR = `Value exceeds maximum validation depth (${MAX_DEPTH}).`;
const FRAME_DEPTH_ERROR = `Schema exceeds maximum validation recursion depth (${MAX_FRAME_DEPTH}).`;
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

type CachedPattern = CompiledRegex | "limit" | "unsupported";
const SCHEMA_LIMIT = Symbol();

export class JsonSchemaValidationLimitError extends Error {}

export function validateJsonSchema(schema: JsonObject): string | undefined {
  return validateSchema(schema, schema, new Set(), new Map());
}

export function createJsonSchemaValidator(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
  options?: {
    readonly applyDefaults?: boolean;
    readonly failClosed?: boolean | "schema";
    readonly throwOnLimit?: boolean;
  },
): (value: unknown) => StandardSchemaV1.Result<unknown> {
  const { applyDefaults: fill = true, failClosed = false, throwOnLimit = false } = options ?? {};
  const compiledPatterns = new Map<string, CachedPattern>();
  const compileBudget: RegexCompileBudget = [0, 0];
  let schemaChecked = false;
  let schemaError: string | null = null;
  let schemaLimit = false;
  let warned = false;
  const warnOnce = (reason: string): void => {
    if (!warned) {
      warned = true;
      console.warn(
        `[eve] Tool schema cannot validate values locally; passing them through unvalidated: ${reason}`,
      );
    }
  };
  const failSchema = (value: unknown, reason: string) => {
    if (failClosed !== false) return { issues: [{ message: reason }] };
    warnOnce(reason);
    return { value };
  };

  return (value) => {
    if (!schemaChecked) {
      schemaChecked = true;
      const result = validateSchema(schema, compiledPatterns, compileBudget);
      if (result === SCHEMA_LIMIT) schemaLimit = true;
      else schemaError = result ?? null;
    }
    if (schemaLimit) {
      if (throwOnLimit) throw new JsonSchemaValidationLimitError(BUDGET_ERROR);
      return { issues: [{ message: BUDGET_ERROR }] };
    }
    if (schemaError !== null) return failSchema(value, schemaError);
    if (value === undefined) return { issues: [{ message: "Expected a JSON value." }] };

    const validateRoot = (rootValue: unknown): StandardSchemaV1.Issue[] => {
      const push = (
        out: StandardSchemaV1.Issue[],
        path: readonly string[],
        message: string,
      ): void => {
        if (out.length >= MAX_ISSUES) return;
        out.push(path.length === 0 ? { message } : { message, path: [...path] });
      };

      const append = (
        target: StandardSchemaV1.Issue[],
        source: readonly StandardSchemaV1.Issue[],
      ): void => {
        for (const issue of source) if (target.length < MAX_ISSUES) target.push(issue);
      };

      const copySet = (
        source: ReadonlySet<number | string>,
        target: Set<number | string>,
      ): void => {
        for (const entry of source) target.add(entry);
      };

      let truncated: readonly [readonly string[], string] | undefined;
      let hadUnknown = false;
      const dynamicScope: JsonObject[] = [schema];

      const probe = (
        sub: unknown,
        val: unknown,
        path: readonly string[],
        instanceDepth: number,
        frameDepth: number,
        resource: JsonObject,
        evaluated?: Set<number | string>,
        collected?: StandardSchemaV1.Issue[],
      ): 0 | 1 | 2 => {
        if (stopReason) return 0;
        const out: StandardSchemaV1.Issue[] = [];
        const child = evaluated && new Set<number | string>();
        const prevUnknown = hadUnknown;
        hadUnknown = false;
        visit(sub, val, path, out, instanceDepth, frameDepth, child, resource);
        const unknown = hadUnknown;
        hadUnknown = prevUnknown;
        if (stopReason || out.length) {
          if (collected && !collected.length) append(collected, out);
          return 0;
        }
        if (child && evaluated) copySet(child, evaluated);
        return unknown ? 2 : 1;
      };

      const MAX_TOTAL_VISITS = 100_000;
      let visits = 0;
      let stopReason: string | undefined;
      const regexBudget: RegexBudget = [0];

      const hitLimit = (
        path: readonly string[],
        out: StandardSchemaV1.Issue[],
        message: string,
        stop = false,
      ): void => {
        if (stop) stopReason ??= message;
        if (throwOnLimit) throw new JsonSchemaValidationLimitError(message);
        truncated ??= [path, message];
        push(out, path, message);
      };

      const visit = (
        rawSchema: unknown,
        val: unknown,
        path: readonly string[],
        out: StandardSchemaV1.Issue[],
        instanceDepth: number,
        frameDepth: number,
        parentEval?: Set<number | string>,
        resource: JsonObject = schema,
      ): void => {
        if (stopReason || out.length >= MAX_ISSUES) return;
        if ((visits += 1) > MAX_TOTAL_VISITS) {
          hitLimit(path, out, BUDGET_ERROR, true);
          return;
        }
        const emit = (message: string): void => push(out, path, message);
        const expected = (op: string, bound: unknown): void => emit(`Expected ${op} ${bound}.`);
        if (isNum(val) && !Number.isFinite(val)) {
          emit("Expected a finite number.");
          return;
        }
        if (instanceDepth > MAX_DEPTH || frameDepth > MAX_FRAME_DEPTH) {
          hitLimit(path, out, instanceDepth > MAX_DEPTH ? DEPTH_ERROR : FRAME_DEPTH_ERROR);
          return;
        }
        const matchPattern = (source: string, text: string): boolean | undefined => {
          const compiled = getCompiledPattern(source, compiledPatterns, compileBudget);
          if (compiled === INVALID_PATTERN) throw new Error(compiled);
          if (compiled === "unsupported") {
            if (failClosed === true || throwOnLimit) {
              hitLimit(path, out, UNSUPPORTED_PATTERN, true);
            } else {
              warnOnce(UNSUPPORTED_PATTERN);
              hadUnknown = true;
            }
            return undefined;
          }
          const ok =
            compiled === "limit" || compiled === "schema-limit"
              ? undefined
              : testBoundedRegex(compiled, text, regexBudget);
          if (ok === undefined) hitLimit(path, out, BUDGET_ERROR, true);
          return ok;
        };
        const checkBounds = (
          actual: number,
          min: unknown,
          max: unknown,
          maxActual = actual,
        ): void => {
          if (isNum(min) && actual < min) expected(">=", min);
          if (isNum(max) && maxActual > max) expected("<=", max);
        };
        const obj = isObject(val) ? val : undefined;
        const checkRequired = (reqs: readonly unknown[]): void => {
          for (const key of reqs) {
            if (isStr(key) && !hasOwn(obj!, key)) {
              emit(`Instance does not have required property ${stringify(key)}.`);
            }
          }
        };
        const seen = new Set<object>();
        const scopeDepth = dynamicScope.length;
        let current: unknown = rawSchema;
        try {
          while (current !== undefined) {
            if (typeof current === "boolean") {
              if (!current) emit("Disallowed value.");
              return;
            }
            if (!isObject(current) || seen.has(current)) return;
            seen.add(current);
            resource = schemaResourceOf(current, resource);
            if (dynamicScope.at(-1) !== resource) {
              dynamicScope.push(resource);
            }
            const { unevaluatedItems, unevaluatedProperties } = current;
            const evaluated =
              parentEval !== undefined ||
              unevaluatedProperties !== undefined ||
              unevaluatedItems !== undefined
                ? new Set<number | string>()
                : undefined;
            const visitChild = (sub: unknown, childVal: unknown, key: number | string): void =>
              visit(
                sub,
                childVal,
                [...path, String(key)],
                out,
                instanceDepth + 1,
                frameDepth + 1,
                undefined,
                resource,
              );
            const visitSame = (sub: unknown, res: JsonObject = resource): void =>
              visit(sub, val, path, out, instanceDepth, frameDepth + 1, evaluated, res);
            const checkExtra = (sub: unknown, skip: ReadonlySet<number | string>): void => {
              for (const key of Object.keys(obj!)) {
                if (stopReason || out.length >= MAX_ISSUES) return;
                if (skip.has(key)) continue;
                evaluated?.add(key);
                if (sub === false) emit(`Unrecognized key: ${stringify(key)}`);
                else visitChild(sub, obj![key], key);
              }
            };
            const subProbe = (
              sub: unknown,
              ev?: Set<number | string>,
              col?: StandardSchemaV1.Issue[],
            ): 0 | 1 | 2 => probe(sub, val, path, instanceDepth, frameDepth + 1, resource, ev, col);
            const checkUnion = (branches: readonly unknown[], exactOne: boolean): void => {
              let definite = 0;
              let unknown = 0;
              const branchIssues: StandardSchemaV1.Issue[] = [];
              for (const sub of branches) {
                if (stopReason) return;
                const res = subProbe(sub, evaluated, branchIssues);
                if (res === 1) definite += 1;
                else if (res === 2) unknown += 1;
              }
              if (stopReason) return;
              const possible = definite + unknown;
              if (exactOne ? definite > 1 || possible === 0 : possible === 0) {
                if (possible === 0 && branchIssues.length) append(out, branchIssues);
                else emit(exactOne ? "Must match exactly one schema." : "No matching schema.");
              } else if (unknown > 0 && (exactOne || definite === 0)) {
                hadUnknown = true;
              }
            };

            if (current.type !== undefined && !matchesType(current.type, val)) {
              const actual = val === null ? "null" : isArr(val) ? "array" : typeof val;
              const expected = isArr(current.type)
                ? current.type.map((entry) => stringify(entry)).join(" or ")
                : stringify(current.type);
              emit(`Instance type "${actual}" is invalid. Expected ${expected}.`);
            } else {
              if ("const" in current && !jsonEqual(val, current.const)) {
                emit(`Expected ${stringify(current.const)}.`);
              }
              if (isArr(current.enum) && !current.enum.some((entry) => jsonEqual(val, entry))) {
                emit("Invalid enum value.");
              }
              if (isNum(val)) {
                const {
                  exclusiveMaximum: exMax,
                  exclusiveMinimum: exMin,
                  maximum: max,
                  minimum: min,
                  multipleOf: mul,
                } = current;
                if (isNum(min) && (exMin === true ? val <= min : val < min)) expected(">=", min);
                if (isNum(max) && (exMax === true ? val >= max : val > max)) expected("<=", max);
                if (isNum(exMin) && val <= exMin) expected(">", exMin);
                if (isNum(exMax) && val >= exMax) expected("<", exMax);
                if (
                  isNum(mul) &&
                  mul > 0 &&
                  !(Number.isInteger(mul)
                    ? val % mul === 0
                    : Math.abs(val / mul - Math.round(val / mul)) <= 1e-9)
                ) {
                  expected("multiple of", mul);
                }
              }
              if (isStr(val)) {
                if (isNum(current.minLength) || isNum(current.maxLength)) {
                  checkBounds(codePointLength(val), current.minLength, current.maxLength);
                }
                if (isStr(current.pattern) && matchPattern(current.pattern, val) === false) {
                  emit(`Invalid pattern.`);
                }
              }
              if (isArr(val)) {
                const { items, prefixItems } = current;
                checkBounds(val.length, current.minItems, current.maxItems);
                if (current.uniqueItems === true && hasDuplicateItems(val))
                  emit("Items must be unique.");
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
                for (let i = 0; i < val.length; i += 1) {
                  const sub = i < tupleLen ? tuple![i] : rest;
                  if (sub === undefined) break;
                  evaluated?.add(i);
                  visitChild(sub, val[i], i);
                }
                if (current.contains !== undefined) {
                  let definite = 0;
                  let unknown = 0;
                  for (let i = 0; i < val.length; i += 1) {
                    if (stopReason) return;
                    const res = probe(
                      current.contains,
                      val[i],
                      [...path, String(i)],
                      instanceDepth + 1,
                      frameDepth + 1,
                      resource,
                    );
                    if (res) {
                      if (res === 1) definite += 1;
                      else unknown += 1;
                      evaluated?.add(i);
                    }
                  }
                  if (stopReason) return;
                  const min = isNum(current.minContains) ? current.minContains : 1;
                  const max = current.maxContains;
                  checkBounds(definite + unknown, min, max, definite);
                  if (unknown > 0 && (definite < min || (isNum(max) && definite + unknown > max))) {
                    hadUnknown = true;
                  }
                }
              }
              if (obj) {
                const {
                  additionalProperties,
                  patternProperties,
                  properties,
                  propertyNames,
                  required,
                } = current;
                const keys = Object.keys(obj);
                checkBounds(keys.length, current.minProperties, current.maxProperties);
                if (isArr(required)) checkRequired(required);
                const props = isObject(properties) ? properties : undefined;
                const patternEntries = isObject(patternProperties)
                  ? Object.entries(patternProperties)
                  : undefined;
                const matched = new Set<string>();
                const markProp = (key: string): void => {
                  matched.add(key);
                  evaluated?.add(key);
                };
                for (const key of keys) {
                  if (stopReason || out.length >= MAX_ISSUES) break;
                  if (propertyNames !== undefined) visitChild(propertyNames, key, key);
                  if (props && hasOwn(props, key)) {
                    markProp(key);
                    visitChild(props[key], obj[key], key);
                  }
                  if (patternEntries) {
                    for (const [source, sub] of patternEntries) {
                      if (stopReason || out.length >= MAX_ISSUES) break;
                      const ok = matchPattern(source, key);
                      if (stopReason) break;
                      if (ok !== false) {
                        markProp(key);
                        if (ok) visitChild(sub, obj[key], key);
                      }
                    }
                  }
                }
                if (stopReason) return;
                if (additionalProperties !== undefined) checkExtra(additionalProperties, matched);
                for (const depMap of [
                  current.dependencies,
                  current.dependentRequired,
                  current.dependentSchemas,
                ]) {
                  if (!isObject(depMap)) continue;
                  for (const [key, dep] of Object.entries(depMap)) {
                    if (stopReason) return;
                    if (!hasOwn(obj, key)) continue;
                    if (isArr(dep)) checkRequired(dep);
                    else visitSame(dep);
                  }
                }
              }
              if (isArr(current.allOf)) {
                for (const sub of current.allOf) visitSame(sub);
              }
              if (isArr(current.anyOf)) checkUnion(current.anyOf, false);
              if (isArr(current.oneOf)) checkUnion(current.oneOf, true);
              if (current.not !== undefined) {
                const res = subProbe(current.not);
                if (res === 1) emit("Disallowed schema.");
                else if (res === 2) hadUnknown = true;
              }
              if (current.if !== undefined) {
                const res = subProbe(current.if, evaluated);
                if (stopReason) return;
                if (res === 2) {
                  hadUnknown = true;
                  if (evaluated) {
                    for (const branch of [current.then, current.else]) {
                      if (branch !== undefined) subProbe(branch, evaluated);
                      if (stopReason) return;
                    }
                  }
                } else {
                  const branch = res === 1 ? current.then : current.else;
                  if (branch !== undefined) visitSame(branch);
                }
              }
            }

            if (stopReason) return;
            const resolved = isStr(current.$ref)
              ? resolveLocalRefWithResource(schema, current.$ref, resource)
              : undefined;
            const resolvedDynamic = isStr(current.$dynamicRef)
              ? resolveDynamicRefWithResource(schema, current.$dynamicRef, resource, dynamicScope)
              : undefined;
            if (resolvedDynamic && (resolved || evaluated)) {
              visitSame(resolvedDynamic.node, resolvedDynamic.resource);
              if (stopReason) return;
            }
            if (evaluated) {
              if (resolved) {
                visitSame(resolved.node, resolved.resource);
                if (stopReason) return;
              }
              if (isArr(val) && unevaluatedItems !== undefined) {
                for (let i = 0; i < val.length; i += 1) {
                  if (stopReason) return;
                  if (evaluated.has(i)) continue;
                  evaluated.add(i);
                  visitChild(unevaluatedItems, val[i], i);
                }
              }
              if (obj && unevaluatedProperties !== undefined) {
                checkExtra(unevaluatedProperties, evaluated);
              }
              if (parentEval) copySet(evaluated, parentEval);
              if (resolved || resolvedDynamic) return;
            }
            const nextTarget = resolved ?? resolvedDynamic;
            if (nextTarget) {
              resource = nextTarget.resource;
              current = nextTarget.node;
            } else {
              current = undefined;
            }
          }
        } finally {
          dynamicScope.length = scopeDepth;
        }
      };

      const issues: StandardSchemaV1.Issue[] = [];
      visit(schema, rootValue, [], issues, 0, 0);
      if (stopReason) {
        if (!issues.some((i) => i.message === stopReason)) {
          push(issues, truncated?.[0] ?? [], stopReason);
        }
      } else if (truncated && !issues.length) {
        push(issues, truncated[0], truncated[1]);
      }
      return issues;
    };

    let issues: StandardSchemaV1.Issue[];
    try {
      issues = validateRoot(value);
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

function validateSchema(
  root: JsonObject,
  compiledPatterns: Map<string, CachedPattern>,
  compileBudget: RegexCompileBudget,
): string | typeof SCHEMA_LIMIT | undefined {
  const invalid = (what: string): string => `invalid ${what}`;
  const isJsonType = (value: unknown): boolean => isStr(value) && JSON_TYPES.has(value);
  const seen = new Set<object>();
  const stack: Array<readonly [schema: unknown, resource: JsonObject]> = [[root, root]];

  while (stack.length > 0) {
    const [schema, resource] = stack.pop()!;
    if (typeof schema === "boolean") continue;
    if (!isObject(schema)) return invalid("subschema");
    if (seen.has(schema)) continue;
    seen.add(schema);

    const activeResource = schemaResourceOf(schema, resource);
    const { $dynamicRef: dynamicRef, $ref: ref, enum: values, pattern, required, type } = schema;
    if (ref !== undefined) {
      const resolved = resolveLocalRefWithResource(root, ref, activeResource);
      if (resolved === undefined) return "unresolvable $ref";
      if (typeof resolved.node !== "boolean") stack.push([resolved.node, resolved.resource]);
    }
    if (dynamicRef !== undefined) {
      const resolved = resolveDynamicRefWithResource(root, dynamicRef, activeResource, [
        root,
        activeResource,
      ]);
      if (resolved === undefined) return "unresolvable $dynamicRef";
      if (typeof resolved.node !== "boolean") stack.push([resolved.node, resolved.resource]);
    }
    if (type !== undefined && !(isArr(type) ? type.every(isJsonType) : isJsonType(type))) {
      return "unsupported type";
    }
    if (values !== undefined && !isArr(values)) return invalid("enum");
    if (required !== undefined && !isStringArray(required)) return invalid("required");
    if (pattern !== undefined) {
      const compiled = getCompiledPattern(pattern, compiledPatterns, compileBudget);
      if (compiled === INVALID_PATTERN) return INVALID_PATTERN;
      if (compiled === "schema-limit") {
        compiledPatterns.clear();
        return SCHEMA_LIMIT;
      }
    }

    for (const key of SUBSCHEMA_KEYWORDS) {
      if (key in schema && typeof schema[key] !== "boolean") {
        stack.push([schema[key], activeResource]);
      }
    }
    if (schema.items !== undefined) {
      if (isArr(schema.items)) {
        for (const sub of schema.items) {
          if (typeof sub !== "boolean") stack.push([sub, activeResource]);
        }
      } else if (typeof schema.items !== "boolean") {
        stack.push([schema.items, activeResource]);
      }
    }
    for (const key of SUBSCHEMA_LIST_KEYWORDS) {
      const list = schema[key];
      if (list === undefined) continue;
      if (!isArr(list)) return invalid(key);
      for (const sub of list) {
        if (typeof sub !== "boolean") stack.push([sub, activeResource]);
      }
    }
    for (const key of SUBSCHEMA_MAP_KEYWORDS) {
      const map = schema[key];
      if (map === undefined) continue;
      if (!isObject(map)) return invalid(key);
      for (const [k, sub] of Object.entries(map)) {
        if (key === "patternProperties") {
          const compiled = getCompiledPattern(k, compiledPatterns, compileBudget);
          if (compiled === INVALID_PATTERN) return INVALID_PATTERN;
          if (compiled === "schema-limit") {
            compiledPatterns.clear();
            return SCHEMA_LIMIT;
          }
        }
        if (key === "dependencies" && isArr(sub)) {
          if (!isStringArray(sub)) return invalid(key);
          continue;
        }
        if (typeof sub !== "boolean") stack.push([sub, activeResource]);
      }
    }
    if (
      schema.dependentRequired !== undefined &&
      (!isObject(schema.dependentRequired) ||
        !Object.values(schema.dependentRequired).every(isStringArray))
    ) {
      return invalid("dependentRequired");
    }
  }
  return undefined;
}

function isStringArray(value: unknown): value is readonly string[] {
  return isArr(value) && value.every(isStr);
}

function getCompiledPattern(
  value: unknown,
  compiledPatterns: Map<string, CachedPattern>,
  compileBudget: RegexCompileBudget,
): CachedPattern | typeof INVALID_PATTERN | "schema-limit" {
  if (!isStr(value)) return INVALID_PATTERN;
  const existing = compiledPatterns.get(value);
  if (existing !== undefined) return existing;
  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) return "schema-limit";
  const result = compileBoundedRegex(value, compileBudget);
  if (result === "invalid") return INVALID_PATTERN;
  if (result === "schema-limit") return "schema-limit";
  compiledPatterns.set(value, result);
  return result;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (isArr(a)) return isArr(b) && a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => hasOwn(b, k) && jsonEqual(a[k], b[k]))
    );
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

function applyDefaults(
  root: JsonObject,
  schema: unknown,
  value: unknown,
  resource: JsonObject = root,
): unknown {
  let result = value;
  for (const { node, resource: activeResource } of followRefsWithResource(root, schema, resource)) {
    const { items, properties } = node;
    if (isObject(result) && isObject(properties)) {
      let updated = result;
      for (const [key, property] of Object.entries(properties)) {
        const current = hasOwn(result, key) ? result[key] : undefined;
        let next = current;
        if (current === undefined) {
          for (const { node: propNode } of followRefsWithResource(root, property, activeResource)) {
            if ("default" in propNode) {
              next = structuredClone(propNode.default);
              break;
            }
          }
        } else {
          next = applyDefaults(root, property, current, activeResource);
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
      const next = result.map((item) => applyDefaults(root, items, item, activeResource));
      if (next.some((item, index) => item !== (result as unknown[])[index])) result = next;
    }
  }
  return result;
}
