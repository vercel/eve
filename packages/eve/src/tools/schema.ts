import type { FlexibleSchema, JSONSchema7, Schema } from "ai";

import { Validator, type OutputUnit } from "#compiled/@cfworker/json-schema/index.js";
import { TypeValidationError } from "#compiled/@ai-sdk/provider/index.js";
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "#compiled/@standard-schema/spec/index.js";

import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import {
  isJsonObjectValue,
  parseJsonObject,
  type JsonObject,
  type JsonValue,
} from "#shared/json.js";
import {
  emitJsonSchema,
  getStandardSchemaProperties,
  readJsonSchemaEmitter,
  type SchemaDirection,
  type SchemaResult,
} from "#tools/schema-emission.js";

export { serializeOutputSchema } from "#tools/schema-emission.js";

/**
 * eve-owned schema contract for tool input and output schemas: a Standard
 * Schema validator that can also emit JSON Schema. Author schemas (Zod,
 * Valibot, ArkType) implement it directly; plain JSON Schema data is lowered
 * onto it by {@link defineJsonSchema}.
 */
export type ToolSchema<Input = unknown, Output = Input> = StandardSchemaV1<Input, Output> &
  StandardJSONSchemaV1<Input, Output>;

export type ToolSchemaSource = StandardJSONSchemaV1 | StandardSchemaV1 | Record<string, unknown>;

export function toInputSchema<T extends ToolSchemaSource | null | undefined>(
  source: T,
): SchemaResult<T, ToolSchema> {
  return toSchema(source, "input") as SchemaResult<T, ToolSchema>;
}

export function toOutputSchema<T extends ToolSchemaSource | null | undefined>(
  source: T,
): SchemaResult<T, ToolSchema> {
  return toSchema(source, "output") as SchemaResult<T, ToolSchema>;
}

export function serializeInputSchema<T extends ToolSchemaSource | null | undefined>(
  source: T,
): SchemaResult<T, JsonObject> {
  return serializeSchema(source, "input") as SchemaResult<T, JsonObject>;
}

export function serializeModelInputSchema<T extends ToolSchemaSource | null | undefined>(
  source: T,
): SchemaResult<T, JsonObject> {
  const schema = toSchema(source, "input");
  return (
    schema === null || schema === undefined ? schema : toModelJsonSchema(schema, "input")
  ) as SchemaResult<T, JsonObject>;
}

export function isToolSchema(value: unknown): value is ToolSchema {
  const properties = getStandardSchemaProperties(value);
  if (properties === undefined) return false;

  const jsonSchema = properties.jsonSchema;
  return (
    typeof properties.validate === "function" &&
    typeof jsonSchema === "object" &&
    jsonSchema !== null &&
    typeof (jsonSchema as Record<string, unknown>).input === "function" &&
    typeof (jsonSchema as Record<string, unknown>).output === "function"
  );
}

/**
 * Builds a {@link ToolSchema} from plain JSON Schema data. The schema is
 * advertised exactly as given, and values are validated against it with a
 * JSON Schema 2020-12 validator that also accepts draft-07 constructs.
 *
 * `format` is treated as an annotation, as JSON Schema 2020-12 specifies by
 * default. A valid value's omitted properties receive their `default` values.
 * A schema the validator cannot evaluate faithfully (unknown `type`
 * names, invalid `pattern` expressions, unresolvable `$ref`s) is still
 * advertised, but its values pass through unvalidated; the tool's executor,
 * such as a remote MCP server, remains the authority for its own contract.
 *
 * `check` runs after the JSON Schema accepts a value and reports a message
 * for constraints JSON Schema cannot express.
 */
export function defineJsonSchema<T = unknown>(
  schema: JsonObject,
  check?: (value: T) => string | undefined,
): ToolSchema<T> {
  const emit = (): Record<string, unknown> => structuredClone(schema) as Record<string, unknown>;
  const toolSchema = {
    "~standard": {
      version: 1,
      vendor: "eve",
      validate: createJsonSchemaValidator(
        schema,
        check as ((value: unknown) => string | undefined) | undefined,
      ),
      jsonSchema: { input: emit, output: emit },
    },
  } as ToolSchema<T>;
  plainJsonSchemas.add(toolSchema);
  return toolSchema;
}

const plainJsonSchemas = new WeakSet<object>();

export function refineJsonSchema(
  schema: JsonObject,
  refine: (value: unknown) => Promise<StandardSchemaV1.Result<unknown>>,
): ToolSchema {
  const base = defineJsonSchema(schema);
  const refined = {
    "~standard": {
      ...base["~standard"],
      validate: async (value: unknown) => {
        const result = await base["~standard"].validate(value);
        return result.issues === undefined ? await refine(result.value) : result;
      },
    },
  } as ToolSchema;
  plainJsonSchemas.add(refined);
  return refined;
}

/**
 * A JSON Schema advertised exactly as written whose values `prepare` repairs
 * before validation, for argument shapes models are known to send instead.
 */
export function prepareJsonSchema<T = unknown>(
  schema: JsonObject,
  prepare: (value: unknown) => unknown,
): ToolSchema<T> {
  const base = defineJsonSchema<T>(schema);
  const prepared = {
    "~standard": {
      ...base["~standard"],
      validate: (value: unknown) => base["~standard"].validate(prepare(value)),
    },
  } as ToolSchema<T>;
  plainJsonSchemas.add(prepared);
  return prepared;
}

export interface OptionalStringProperty {
  readonly description: string;
  readonly name: string;
}

export function withOptionalStringProperty(
  schema: ToolSchema,
  property: OptionalStringProperty,
): ToolSchema {
  const emit = (): Record<string, unknown> =>
    addOptionalStringProperty(serializeInputSchema(schema), property);
  const extended = {
    "~standard": {
      version: 1,
      vendor: "eve",
      validate: (value: unknown) => validateWithProperty(schema, property.name, value),
      jsonSchema: { input: emit, output: emit },
    },
  } as ToolSchema;
  if (plainJsonSchemas.has(schema)) plainJsonSchemas.add(extended);
  return extended;
}

function addOptionalStringProperty(
  schema: JsonObject,
  property: OptionalStringProperty,
): Record<string, unknown> {
  const properties = isObject(schema.properties) ? schema.properties : {};
  return {
    ...schema,
    type: schema.type ?? "object",
    properties: {
      ...properties,
      [property.name]: { description: property.description, type: "string" },
    },
  };
}

async function validateWithProperty(
  schema: ToolSchema,
  name: string,
  value: unknown,
): Promise<StandardSchemaV1.Result<unknown>> {
  if (!isObject(value) || !(name in value)) return await schema["~standard"].validate(value);
  const { [name]: propertyValue, ...rest } = value;
  if (typeof propertyValue !== "string") {
    return { issues: [{ message: `Expected "${name}" to be a string.`, path: [name] }] };
  }
  const result = await schema["~standard"].validate(rest);
  if (result.issues !== undefined || !isObject(result.value)) return result;
  return { value: { ...result.value, [name]: propertyValue } };
}

export const UNSPECIFIED_INPUT_SCHEMA: ToolSchema = defineJsonSchema({});

const AI_SDK_SCHEMA = Symbol.for("vercel.ai.schema");

type AiAsSchema = typeof import("ai").asSchema;

let cachedAsSchema: AiAsSchema | undefined;

const LEGACY_ZOD_ERROR =
  "Zod 3 input schemas require a Node.js runtime with the `ai` package available. Upgrade to Zod 4 or provide a plain JSON Schema object.";

function loadLegacyZodAsSchema(): AiAsSchema {
  if (cachedAsSchema !== undefined) return cachedAsSchema;
  const nodeModule =
    typeof process === "undefined"
      ? undefined
      : ((process as { readonly getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.(
          "node:module",
        ) as typeof import("node:module") | undefined);
  if (nodeModule === undefined) {
    throw new Error(LEGACY_ZOD_ERROR);
  }
  let ai: { readonly asSchema: AiAsSchema };
  try {
    ai = nodeModule.createRequire(import.meta.url)("ai") as { readonly asSchema: AiAsSchema };
  } catch {
    try {
      ai = nodeModule.createRequire(`${process.cwd()}/package.json`)("ai") as {
        readonly asSchema: AiAsSchema;
      };
    } catch (cause) {
      throw new Error(LEGACY_ZOD_ERROR, { cause });
    }
  }
  cachedAsSchema = ai.asSchema;
  return cachedAsSchema;
}

export function toModelSchema(schema: FlexibleSchema, direction: SchemaDirection): FlexibleSchema;
export function toModelSchema(
  schema: FlexibleSchema | undefined,
  direction: SchemaDirection,
): FlexibleSchema | undefined;
export function toModelSchema(
  schema: FlexibleSchema | undefined,
  direction: SchemaDirection,
): FlexibleSchema | undefined {
  if (typeof getStandardSchemaProperties(schema)?.validate !== "function") {
    return schema;
  }
  const source = schema as StandardSchemaV1;
  let resolvedJsonSchema: JSONSchema7 | undefined;
  const lowered: Record<PropertyKey, unknown> = {
    [AI_SDK_SCHEMA]: true,
    _type: undefined,
    get jsonSchema() {
      resolvedJsonSchema ??= toModelJsonSchema(source, direction) as JSONSchema7;
      return resolvedJsonSchema;
    },
    validate: async (value: unknown) => {
      const result = await source["~standard"].validate(value);
      return result.issues === undefined
        ? { success: true as const, value: result.value }
        : {
            success: false as const,
            error: new TypeValidationError({ value, cause: result.issues }),
          };
    },
  };
  return lowered as Schema;
}

function toModelJsonSchema(source: StandardSchemaV1, direction: SchemaDirection): JsonObject {
  const json = serializeSchema(source, direction) as JsonObject;
  return plainJsonSchemas.has(source) ? json : (closeObjectSchemas(json) as JsonObject);
}

function closeObjectSchemas(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  const node: Record<string, unknown> = { ...schema };
  const { type } = node;
  if (type === "object" || (Array.isArray(type) && type.includes("object"))) {
    node.additionalProperties = isObject(node.additionalProperties)
      ? closeObjectSchemas(node.additionalProperties)
      : false;
    if (isObject(node.properties)) node.properties = mapValues(node.properties, closeObjectSchemas);
  }
  if (Array.isArray(node.items)) node.items = node.items.map(closeObjectSchemas);
  else if (isObject(node.items)) node.items = closeObjectSchemas(node.items);
  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const list = node[keyword];
    if (Array.isArray(list)) node[keyword] = list.map(closeObjectSchemas);
  }
  if (isObject(node.definitions))
    node.definitions = mapValues(node.definitions, closeObjectSchemas);
  return node;
}

function mapValues(
  record: Record<string, unknown>,
  map: (value: unknown) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]));
}

function toSchema(
  source: ToolSchemaSource | null | undefined,
  direction: SchemaDirection,
): ToolSchema | null | undefined {
  if (source === null || source === undefined) return source;
  if (isToolSchema(source)) return source;
  return defineJsonSchema(toJsonObject(source, direction));
}

function serializeSchema(
  source: ToolSchemaSource | null | undefined,
  direction: SchemaDirection,
): JsonObject | null | undefined {
  if (source === null || source === undefined) return source;
  return toJsonObject(source, direction);
}

function toJsonObject(source: ToolSchemaSource, direction: SchemaDirection): JsonObject {
  if (direction === "input" && isLegacyZodSchema(source)) {
    const asSchema = loadLegacyZodAsSchema();
    const schema = asSchema(source as Parameters<AiAsSchema>[0]);
    const { $schema: _schemaVersion, ...canonical } = parseJsonObject(schema.jsonSchema);
    return canonical;
  }
  return emitJsonSchema(source, direction);
}

function isLegacyZodSchema(source: ToolSchemaSource): boolean {
  const standard = getStandardSchemaProperties(source);
  return (
    standard !== undefined &&
    standard.vendor === "zod" &&
    readJsonSchemaEmitter(standard, "input") === undefined
  );
}

type ValidateFn = (value: unknown) => StandardSchemaV1.Result<unknown>;

function createJsonSchemaValidator(
  schema: JsonObject,
  check: ((value: unknown) => string | undefined) | undefined,
): ValidateFn {
  let validator: Validator | null | undefined;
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
        return passThrough(value, built);
      }
      validator = built;
    }
    if (validator === null) return { value };

    let result;
    try {
      result = validator.validate(value);
    } catch (error) {
      if (value === undefined) return { issues: [{ message: "Expected a JSON value." }] };
      return passThrough(value, toErrorMessage(error));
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

export function* followRefs(root: JsonObject, schema: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<object>();
  let node = schema;
  while (isObject(node) && !seen.has(node)) {
    seen.add(node);
    yield node;
    node = resolveLocalRef(root, node.$ref);
  }
}

function resolveLocalRef(root: JsonObject, ref: unknown): unknown {
  if (typeof ref !== "string" || (ref !== "#" && !ref.startsWith("#/"))) return undefined;
  let node: unknown = root;
  for (const segment of decodePointer(ref)) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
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

export function rebaseLocalJsonSchemaRefs(schema: JsonObject, prefix: string): JsonObject {
  if (typeof schema.$id === "string" && schema.$id !== "" && !schema.$id.startsWith("#"))
    return schema;

  const node = { ...schema };
  const { $ref } = node;
  if (typeof $ref === "string" && ($ref === "#" || $ref.startsWith("#/"))) {
    node.$ref = prefix + $ref.slice(1);
  }

  const rebase = (value: JsonValue): JsonValue =>
    isJsonObjectValue(value) ? rebaseLocalJsonSchemaRefs(value, prefix) : value;
  for (const keyword of ["items", ...SUBSCHEMA_KEYWORDS, ...SUBSCHEMA_LIST_KEYWORDS]) {
    const value = node[keyword];
    if (value !== undefined)
      node[keyword] = Array.isArray(value) ? value.map(rebase) : rebase(value);
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const value = node[keyword];
    if (isJsonObjectValue(value)) {
      node[keyword] = Object.fromEntries(
        Object.entries(value).map(([key, subschema]) => [key, rebase(subschema)]),
      );
    }
  }
  return node;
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

const CLOSED_OBJECT_KEYWORD = /\/(?:additional|unevaluated)Properties$/;

interface Failure {
  readonly keyword: string;
  readonly location: string;
  readonly message: string;
  readonly object?: string;
}

function toIssues(errors: readonly OutputUnit[]): StandardSchemaV1.Issue[] {
  const failures: Failure[] = [];
  for (let index = 0; index < errors.length; index++) {
    const unit = errors[index]!;
    const rejected = errors[index + 1];
    if (CLOSED_OBJECT_KEYWORD.test(unit.keywordLocation) && rejected?.keyword === "false") {
      const key = decodePointer(rejected.instanceLocation).at(-1);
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
      const path = decodePointer(object ?? location);
      return path.length === 0 ? { message } : { message, path };
    });
}

function decodePointer(location: string): string[] {
  return location
    .split("/")
    .slice(1)
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {}
      return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
    });
}
