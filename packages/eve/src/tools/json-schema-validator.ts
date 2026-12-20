import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";

import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import {
  followRefs,
  followRefsWithResource,
  resolveDynamicRefWithResource,
  resolveLocalRef,
  resolveLocalRefWithResource,
  SUBSCHEMA_KEYWORDS,
  SUBSCHEMA_LIST_KEYWORDS,
  SUBSCHEMA_MAP_KEYWORDS,
} from "#tools/json-schema-refs.js";

const JSON_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);
const MAX_DEPTH = 64;
const MAX_SCHEMA_DEPTH = 256;
const MAX_ISSUES = 32;

function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function hasDuplicateItems(value: readonly unknown[]): boolean {
  let primitives: Set<unknown> | undefined;
  let complex: unknown[] | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (item === null || typeof item !== "object") {
      const key = typeof item === "number" && Object.is(item, -0) ? 0 : item;
      primitives ??= new Set();
      if (primitives.has(key)) return true;
      primitives.add(key);
    } else {
      if (complex !== undefined) {
        for (let j = 0; j < complex.length; j += 1) {
          if (jsonEqual(item, complex[j])) return true;
        }
      } else {
        complex = [];
      }
      complex.push(item);
    }
  }
  return false;
}
const isArr = Array.isArray;
const hasOwn = Object.hasOwn;
const stringify = JSON.stringify;
const isNum = (v: unknown): v is number => typeof v === "number";
const isStr = (v: unknown): v is string => typeof v === "string";

export function createJsonSchemaValidator(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
  options?: { readonly failClosed?: boolean },
): (value: unknown) => StandardSchemaV1.Result<unknown> {
  const failClosed = options?.failClosed === true;
  let schemaChecked = false;
  let schemaError: string | null = null;
  let warned = false;
  const passThrough = (value: unknown, reason: string) => {
    if (!warned) {
      warned = true;
      console.warn(
        `[eve] Tool schema cannot validate values locally; passing them through unvalidated: ${reason}`,
      );
    }
    return { value };
  };

  return (value) => {
    if (!schemaChecked) {
      schemaChecked = true;
      schemaError = validateSchema(schema, schema, new Set()) ?? null;
    }
    if (schemaError !== null) {
      return failClosed ? { issues: [{ message: schemaError }] } : passThrough(value, schemaError);
    }
    if (value === undefined) return { issues: [{ message: "Expected a JSON value." }] };

    let issues: StandardSchemaV1.Issue[];
    try {
      issues = validateRoot(schema, value);
    } catch (error) {
      const message = toErrorMessage(error);
      return failClosed ? { issues: [{ message }] } : passThrough(value, message);
    }
    if (issues.length > 0) return { issues };

    const filled = applyDefaults(schema, schema, value);
    const message = check?.(filled);
    return message === undefined ? { value: filled } : { issues: [{ message }] };
  };
}

function schemaResourceOf(schema: Record<string, unknown>, current: JsonObject): JsonObject {
  const id =
    typeof schema.$id === "string" ? schema.$id : typeof schema.id === "string" ? schema.id : "";
  return id.length > 0 && !id.startsWith("#") ? (schema as JsonObject) : current;
}

function validateSchema(
  root: JsonObject,
  schema: unknown,
  seen: Set<object>,
  resource: JsonObject = root,
): string | undefined {
  if (typeof schema === "boolean") return undefined;
  if (!isObject(schema)) return "invalid subschema";
  if (seen.has(schema)) return undefined;
  seen.add(schema);

  const activeResource = schemaResourceOf(schema, resource);
  const { $dynamicRef: dynamicRef, $ref: ref, enum: values, pattern, required, type } = schema;
  if (ref !== undefined && resolveLocalRef(root, ref, activeResource) === undefined) {
    return "unresolvable $ref";
  }
  if (
    dynamicRef !== undefined &&
    resolveDynamicRefWithResource(root, dynamicRef, activeResource, [root, activeResource]) ===
      undefined
  ) {
    return "unresolvable $dynamicRef";
  }
  if (type !== undefined && !(isArr(type) ? type.every(isJsonType) : isJsonType(type))) {
    return "unsupported type";
  }
  if (values !== undefined && !isArr(values)) return "invalid enum";
  if (required !== undefined && !isStringArray(required)) return "invalid required";
  if (pattern !== undefined && !isRegExpSource(pattern)) return "invalid pattern";

  const subs: unknown[] = [];
  for (const key of SUBSCHEMA_KEYWORDS) {
    if (key in schema) subs.push(schema[key]);
  }
  if (schema.items !== undefined) {
    subs.push(...(isArr(schema.items) ? schema.items : [schema.items]));
  }
  for (const key of SUBSCHEMA_LIST_KEYWORDS) {
    const list = schema[key];
    if (list === undefined) continue;
    if (!isArr(list)) return `invalid ${key}`;
    subs.push(...list);
  }
  for (const key of SUBSCHEMA_MAP_KEYWORDS) {
    const map = schema[key];
    if (map === undefined) continue;
    if (!isObject(map)) return `invalid ${key}`;
    for (const [k, sub] of Object.entries(map)) {
      if (key === "patternProperties" && !isRegExpSource(k)) return "invalid pattern";
      if (key === "dependencies" && isArr(sub)) {
        if (!isStringArray(sub)) return "invalid dependencies";
        continue;
      }
      subs.push(sub);
    }
  }
  if (
    schema.dependentRequired !== undefined &&
    (!isObject(schema.dependentRequired) ||
      !Object.values(schema.dependentRequired).every(isStringArray))
  ) {
    return "invalid dependentRequired";
  }
  for (const sub of subs) {
    const err = validateSchema(root, sub, seen, activeResource);
    if (err !== undefined) return err;
  }
  return undefined;
}

function isJsonType(value: unknown): boolean {
  return isStr(value) && JSON_TYPES.has(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return isArr(value) && value.every(isStr);
}

function isRegExpSource(value: unknown): boolean {
  if (!isStr(value)) return false;
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const k of keys) if (!Object.hasOwn(b, k) || !jsonEqual(a[k], b[k])) return false;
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

function validateRoot(root: JsonObject, rootValue: unknown): StandardSchemaV1.Issue[] {
  const push = (out: StandardSchemaV1.Issue[], path: readonly string[], message: string): void => {
    if (out.length >= MAX_ISSUES) return;
    out.push(path.length === 0 ? { message } : { message, path: [...path] });
  };

  const appendIssues = (
    target: StandardSchemaV1.Issue[],
    source: readonly StandardSchemaV1.Issue[],
  ): void => {
    for (const issue of source) {
      if (target.length >= MAX_ISSUES) return;
      target.push(issue);
    }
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

  const probe = (
    schema: unknown,
    value: unknown,
    path: readonly string[],
    instanceDepth: number,
    schemaDepth: number,
    resource: JsonObject,
    dynamicScope: readonly JsonObject[],
    evaluated?: Set<number | string>,
    collected?: StandardSchemaV1.Issue[],
  ): boolean => {
    const out: StandardSchemaV1.Issue[] = [];
    const child = evaluated && new Set<number | string>();
    visit(schema, value, path, out, instanceDepth, schemaDepth, child, resource, dynamicScope);
    if (out.length > 0) {
      if (collected !== undefined && collected.length === 0) appendIssues(collected, out);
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
    instanceDepth: number,
    resource: JsonObject,
    dynamicScope: readonly JsonObject[],
    evaluated?: Set<number | string>,
  ): void => {
    for (const key of Object.keys(obj)) {
      if (skip.has(key)) continue;
      evaluated?.add(key);
      if (sub === false) push(out, path, `Unrecognized key: ${stringify(key)}`);
      else
        visit(
          sub,
          obj[key],
          [...path, key],
          out,
          instanceDepth + 1,
          0,
          undefined,
          resource,
          dynamicScope,
        );
    }
  };

  const MAX_BRANCH_VISITS = 4_096;
  const MAX_TOTAL_VISITS = 100_000;
  let visits = 0;
  let branchVisits = 0;
  let budgetExceeded = false;

  const visit = (
    rawSchema: unknown,
    value: unknown,
    path: readonly string[],
    out: StandardSchemaV1.Issue[],
    instanceDepth: number,
    schemaDepth: number,
    parentEval?: Set<number | string>,
    resource: JsonObject = root,
    dynamicScope: readonly JsonObject[] = [root],
    fromBranch = false,
  ): void => {
    if (budgetExceeded || out.length >= MAX_ISSUES) return;
    visits += 1;
    if (fromBranch) branchVisits += 1;
    if (branchVisits > MAX_BRANCH_VISITS || visits > MAX_TOTAL_VISITS) {
      budgetExceeded = true;
      truncatedPath ??= path;
      push(out, path, `Schema validation exceeded maximum complexity budget.`);
      return;
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      push(out, path, "Expected a finite number.");
      return;
    }
    if (instanceDepth > MAX_DEPTH || schemaDepth > MAX_SCHEMA_DEPTH) {
      truncatedPath ??= path;
      push(out, path, `Value exceeds maximum validation depth (${String(MAX_DEPTH)}).`);
      return;
    }
    if (isNum(value) && !Number.isFinite(value)) {
      push(out, path, "Expected finite number.");
      return;
    }
    const seen = new Set<object>();
    let current: unknown = rawSchema;
    let scope = dynamicScope;
    while (current !== undefined) {
      if (typeof current === "boolean") {
        if (!current) push(out, path, "Disallowed value.");
        return;
      }
      if (!isObject(current) || seen.has(current)) return;
      seen.add(current);
      const activeResource = schemaResourceOf(current, resource);
      resource = activeResource;
      if (scope.at(-1) !== activeResource) {
        scope = [...scope, activeResource];
      }

      const evaluated =
        parentEval !== undefined ||
        current.unevaluatedProperties !== undefined ||
        current.unevaluatedItems !== undefined
          ? new Set<number | string>()
          : undefined;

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
          if (isStr(current.pattern) && !new RegExp(current.pattern, "u").test(value)) {
            push(out, path, `Invalid pattern.`);
          }
        }
        if (isArr(value)) {
          checkBounds(value.length, current.minItems, current.maxItems, path, out);
          if (current.uniqueItems === true && hasDuplicateItems(value)) {
            push(out, path, "Items must be unique.");
          }
          const hasPrefix = isArr(current.prefixItems);
          const tuple = hasPrefix
            ? (current.prefixItems as readonly unknown[])
            : isArr(current.items)
              ? current.items
              : undefined;
          const rest = hasPrefix
            ? isArr(current.items)
              ? undefined
              : current.items
            : isArr(current.items)
              ? current.additionalItems
              : current.items;
          const start = tuple?.length ?? 0;
          if (tuple !== undefined) {
            for (let i = 0; i < Math.min(tuple.length, value.length); i += 1) {
              evaluated?.add(i);
              visit(
                tuple[i],
                value[i],
                [...path, String(i)],
                out,
                instanceDepth + 1,
                0,
                undefined,
                activeResource,
                scope,
              );
            }
          }
          if (rest !== undefined) {
            for (let i = start; i < value.length; i += 1) {
              evaluated?.add(i);
              visit(
                rest,
                value[i],
                [...path, String(i)],
                out,
                instanceDepth + 1,
                0,
                undefined,
                activeResource,
                scope,
              );
            }
          }
          if (current.contains !== undefined) {
            let matches = 0;
            for (let i = 0; i < value.length; i += 1) {
              if (
                probe(
                  current.contains,
                  value[i],
                  [...path, String(i)],
                  instanceDepth + 1,
                  0,
                  activeResource,
                  scope,
                )
              ) {
                matches += 1;
                evaluated?.add(i);
              }
            }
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
          const keys = Object.keys(value);
          checkBounds(keys.length, current.minProperties, current.maxProperties, path, out);
          if (isArr(current.required)) checkRequired(value, current.required, path, out);
          const props = isObject(current.properties) ? current.properties : undefined;
          const patterns = isObject(current.patternProperties)
            ? Object.entries(current.patternProperties).map(
                ([s, sub]) => [new RegExp(s, "u"), sub] as const,
              )
            : undefined;
          const matched = new Set<string>();
          for (const key of keys) {
            const childPath = [...path, key];
            if (current.propertyNames !== undefined) {
              visit(
                current.propertyNames,
                key,
                childPath,
                out,
                instanceDepth + 1,
                0,
                undefined,
                activeResource,
                scope,
              );
            }
            if (props !== undefined && hasOwn(props, key)) {
              matched.add(key);
              evaluated?.add(key);
              visit(
                props[key],
                value[key],
                childPath,
                out,
                instanceDepth + 1,
                0,
                undefined,
                activeResource,
                scope,
              );
            }
            if (patterns !== undefined) {
              for (const [re, sub] of patterns) {
                if (re.test(key)) {
                  matched.add(key);
                  evaluated?.add(key);
                  visit(
                    sub,
                    value[key],
                    childPath,
                    out,
                    instanceDepth + 1,
                    0,
                    undefined,
                    activeResource,
                    scope,
                  );
                }
              }
            }
          }
          if (current.additionalProperties !== undefined) {
            checkExtra(
              current.additionalProperties,
              value,
              matched,
              path,
              out,
              instanceDepth,
              activeResource,
              scope,
              evaluated,
            );
          }
          for (const depMap of [
            current.dependencies,
            current.dependentRequired,
            current.dependentSchemas,
          ]) {
            if (!isObject(depMap)) continue;
            for (const [key, dep] of Object.entries(depMap)) {
              if (!hasOwn(value, key)) continue;
              if (isArr(dep)) checkRequired(value, dep, path, out);
              else
                visit(
                  dep,
                  value,
                  path,
                  out,
                  instanceDepth,
                  schemaDepth + 1,
                  evaluated,
                  activeResource,
                  scope,
                );
            }
          }
        }
        if (isArr(current.allOf)) {
          for (const sub of current.allOf) {
            visit(
              sub,
              value,
              path,
              out,
              instanceDepth,
              schemaDepth + 1,
              evaluated,
              activeResource,
              scope,
            );
          }
        }
        if (isArr(current.anyOf)) {
          let ok = false;
          const branchIssues: StandardSchemaV1.Issue[] = [];
          for (const sub of current.anyOf) {
            if (
              probe(
                sub,
                value,
                path,
                instanceDepth,
                schemaDepth + 1,
                activeResource,
                scope,
                evaluated,
                branchIssues,
              )
            ) {
              ok = true;
            }
          }
          if (!ok) {
            if (branchIssues.length > 0) appendIssues(out, branchIssues);
            else push(out, path, "No matching schema.");
          }
        }
        if (isArr(current.oneOf)) {
          let count = 0;
          const branchIssues: StandardSchemaV1.Issue[] = [];
          for (const sub of current.oneOf) {
            if (
              probe(
                sub,
                value,
                path,
                instanceDepth,
                schemaDepth + 1,
                activeResource,
                scope,
                evaluated,
                branchIssues,
              )
            ) {
              count += 1;
            }
          }
          if (count === 0 && branchIssues.length > 0) appendIssues(out, branchIssues);
          else if (count !== 1) push(out, path, "Must match exactly one schema.");
        }
        if (
          current.not !== undefined &&
          probe(current.not, value, path, instanceDepth, schemaDepth + 1, activeResource, scope)
        ) {
          push(out, path, "Disallowed schema.");
        }
        if (current.if !== undefined) {
          const branch = probe(
            current.if,
            value,
            path,
            instanceDepth,
            schemaDepth + 1,
            activeResource,
            scope,
            evaluated,
          )
            ? current.then
            : current.else;
          if (branch !== undefined) {
            visit(
              branch,
              value,
              path,
              out,
              instanceDepth,
              schemaDepth + 1,
              evaluated,
              activeResource,
              scope,
            );
          }
        }
      }

      const resolved = isStr(current.$ref)
        ? resolveLocalRefWithResource(root, current.$ref, activeResource)
        : undefined;
      const resolvedDynamic = isStr(current.$dynamicRef)
        ? resolveDynamicRefWithResource(root, current.$dynamicRef, activeResource, scope)
        : undefined;
      if (resolvedDynamic !== undefined && (resolved !== undefined || evaluated !== undefined)) {
        visit(
          resolvedDynamic.node,
          value,
          path,
          out,
          instanceDepth,
          schemaDepth + 1,
          evaluated,
          resolvedDynamic.resource,
          scope,
        );
      }
      if (evaluated !== undefined) {
        if (resolved !== undefined) {
          visit(
            resolved.node,
            value,
            path,
            out,
            instanceDepth,
            schemaDepth + 1,
            evaluated,
            resolved.resource,
            scope,
          );
        }
        if (isArr(value) && current.unevaluatedItems !== undefined) {
          for (let i = 0; i < value.length; i += 1) {
            if (evaluated.has(i)) continue;
            evaluated.add(i);
            visit(
              current.unevaluatedItems,
              value[i],
              [...path, String(i)],
              out,
              instanceDepth + 1,
              0,
              undefined,
              activeResource,
              scope,
            );
          }
        }
        if (isObject(value) && current.unevaluatedProperties !== undefined) {
          checkExtra(
            current.unevaluatedProperties,
            value,
            evaluated,
            path,
            out,
            instanceDepth,
            activeResource,
            scope,
            evaluated,
          );
        }
        if (parentEval !== undefined) {
          for (const entry of evaluated) parentEval.add(entry);
        }
        if (resolved !== undefined || resolvedDynamic !== undefined) return;
      }
      const nextTarget = resolved ?? resolvedDynamic;
      if (nextTarget !== undefined) {
        resource = nextTarget.resource;
        current = nextTarget.node;
      } else {
        current = undefined;
      }
    }
  };

  const issues: StandardSchemaV1.Issue[] = [];
  visit(root, rootValue, [], issues, 0, 0);
  if (truncatedPath !== undefined && issues.length === 0) {
    push(issues, truncatedPath, `Value exceeds maximum validation depth (${String(MAX_DEPTH)}).`);
  }
  return issues;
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
          for (const propNode of followRefs(root, property, activeResource)) {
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
      const list: unknown[] = result;
      const next = list.map((item) => applyDefaults(root, items, item, activeResource));
      if (next.some((item, index) => item !== list[index])) result = next;
    }
  }
  return result;
}
