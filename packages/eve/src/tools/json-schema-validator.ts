import { Validator, type OutputUnit } from "#compiled/@cfworker/json-schema/index.js";
import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";

import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { decodeJsonPointer, followRefs } from "#tools/json-schema-refs.js";

const JSON_TYPES = new Set(["array", "boolean", "integer", "null", "number", "object", "string"]);
const EXCLUSIVE_BOUNDS = [
  ["exclusiveMinimum", "minimum"],
  ["exclusiveMaximum", "maximum"],
] as const;
const SUBSCHEMA_KEYWORDS = [
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;
const SUBSCHEMA_LIST_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const SUBSCHEMA_MAP_KEYWORDS = [
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
] as const;
const CLOSED_OBJECT_KEYWORD = /\/(?:additional|unevaluated)Properties$/;

interface Failure {
  readonly keyword: string;
  readonly location: string;
  readonly message: string;
  readonly object?: string;
}

export function createCfworkerJsonSchemaValidator(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
  options?: { readonly failClosed?: boolean },
): (value: unknown) => StandardSchemaV1.Result<unknown> {
  const failClosed = options?.failClosed === true;
  let validator: Validator | null | undefined;
  let buildError: string | undefined;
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
    if (validator === undefined) {
      const built = buildValidator(schema);
      if (typeof built === "string") {
        validator = null;
        buildError = built;
        return failClosed ? { issues: [{ message: built }] } : passThrough(value, built);
      }
      validator = built;
    }
    if (validator === null) {
      return failClosed ? { issues: [{ message: buildError ?? "Invalid schema." }] } : { value };
    }

    let result;
    try {
      result = validator.validate(value);
    } catch (error) {
      if (value === undefined) return { issues: [{ message: "Expected a JSON value." }] };
      const message = toErrorMessage(error);
      return failClosed ? { issues: [{ message }] } : passThrough(value, message);
    }
    if (!result.valid) return { issues: toIssues(result.errors) };

    const filled = applyDefaults(schema, schema, value);
    const message = check?.(filled);
    return message === undefined ? { value: filled } : { issues: [{ message }] };
  };
}

function applyDefaults(root: JsonObject, schema: unknown, value: unknown): unknown {
  let result = value;
  for (const node of followRefs(root, schema)) {
    const { items, properties } = node;
    if (isObject(result) && isObject(properties)) {
      result = fillProperties(root, properties, result);
    } else if (Array.isArray(result) && isObject(items)) {
      const list: unknown[] = result;
      const next = list.map((item) => applyDefaults(root, items, item));
      if (next.some((item, index) => item !== list[index])) result = next;
    }
  }
  return result;
}

function fillProperties(
  root: JsonObject,
  properties: Record<string, unknown>,
  value: Record<string, unknown>,
): Record<string, unknown> {
  let result = value;
  for (const [key, property] of Object.entries(properties)) {
    const current = Object.hasOwn(value, key) ? value[key] : undefined;
    const next =
      current === undefined ? findDefault(root, property) : applyDefaults(root, property, current);
    if (next === current) continue;
    if (result === value) result = { ...value };
    result[key] = next;
  }
  return result;
}

function findDefault(root: JsonObject, schema: unknown): unknown {
  for (const node of followRefs(root, schema)) {
    if ("default" in node) return structuredClone(node.default);
  }
  return undefined;
}

function buildValidator(schema: JsonObject): Validator | string {
  try {
    const copy = structuredClone(schema) as Record<string, unknown>;
    const problem = prepareForValidation(copy);
    return problem ?? new Validator(copy, "2020-12", false);
  } catch (error) {
    return toErrorMessage(error);
  }
}

function prepareForValidation(schema: unknown): string | undefined {
  if (typeof schema === "boolean") return undefined;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return "a subschema is neither an object nor a boolean";
  }
  const node = schema as Record<string, unknown>;
  delete node.format;
  for (const [flag, bound] of EXCLUSIVE_BOUNDS) {
    if (typeof node[flag] !== "boolean") continue;
    if (node[flag] && typeof node[bound] === "number") {
      node[flag] = node[bound];
      delete node[bound];
    } else {
      delete node[flag];
    }
  }

  const { enum: values, pattern, required, type } = node;
  if (type !== undefined && !(Array.isArray(type) ? type.every(isJsonType) : isJsonType(type))) {
    return `unsupported type ${JSON.stringify(type)}`;
  }
  if (values !== undefined && !Array.isArray(values)) return "`enum` is not an array";
  if (
    required !== undefined &&
    !(Array.isArray(required) && required.every((key) => typeof key === "string"))
  ) {
    return "`required` is not an array of strings";
  }
  if (pattern !== undefined && !isRegExpSource(pattern)) {
    return `invalid pattern ${JSON.stringify(pattern)}`;
  }

  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (keyword in node) {
      const problem = prepareForValidation(node[keyword]);
      if (problem !== undefined) return problem;
    }
  }
  const items = node.items;
  for (const subschema of Array.isArray(items) ? items : items === undefined ? [] : [items]) {
    const problem = prepareForValidation(subschema);
    if (problem !== undefined) return problem;
  }
  for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
    const list = node[keyword];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `\`${keyword}\` is not an array`;
    for (const subschema of list) {
      const problem = prepareForValidation(subschema);
      if (problem !== undefined) return problem;
    }
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const map = node[keyword];
    if (map === undefined) continue;
    if (typeof map !== "object" || map === null || Array.isArray(map)) {
      return `\`${keyword}\` is not an object`;
    }
    for (const [key, subschema] of Object.entries(map)) {
      if (keyword === "patternProperties" && !isRegExpSource(key)) {
        return `invalid pattern ${JSON.stringify(key)}`;
      }
      if (keyword === "dependencies" && Array.isArray(subschema)) continue;
      const problem = prepareForValidation(subschema);
      if (problem !== undefined) return problem;
    }
  }
  return undefined;
}

function isJsonType(value: unknown): boolean {
  return typeof value === "string" && JSON_TYPES.has(value);
}

function isRegExpSource(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    new RegExp(value, "u");
    return true;
  } catch {
    return false;
  }
}

function toIssues(errors: readonly OutputUnit[]): StandardSchemaV1.Issue[] {
  const failures: Failure[] = [];
  for (let index = 0; index < errors.length; index++) {
    const unit = errors[index]!;
    const rejected = errors[index + 1];
    if (CLOSED_OBJECT_KEYWORD.test(unit.keywordLocation) && rejected?.keyword === "false") {
      const key = decodeJsonPointer(rejected.instanceLocation).at(-1);
      failures.push({
        keyword: "false",
        location: rejected.instanceLocation,
        message: `Unrecognized key: ${JSON.stringify(key)}`,
        object: unit.instanceLocation,
      });
      index++;
    } else {
      failures.push({
        keyword: unit.keyword,
        location: unit.instanceLocation,
        message: unit.error,
      });
    }
  }

  const relevant = failures.filter(
    (failure) =>
      failure.object === undefined ||
      !failures.some(
        (other) =>
          other.object === undefined &&
          (other.location === failure.location ||
            other.location.startsWith(`${failure.location}/`)),
      ),
  );
  return relevant
    .filter((failure, index) => {
      const next = relevant[index + 1];
      if (next === undefined) return true;
      if (next.location.startsWith(`${failure.location}/`)) return false;
      return !(failure.keyword === "$ref" && next.location === failure.location);
    })
    .map(({ location, message, object }) => {
      const path = decodeJsonPointer(object ?? location);
      return path.length === 0 ? { message } : { message, path };
    });
}
