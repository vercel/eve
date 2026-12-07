import type { FlexibleSchema, JSONSchema7, Schema } from "ai";

import { TypeValidationError } from "#compiled/@ai-sdk/provider/index.js";
import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "#compiled/@standard-schema/spec/index.js";
import { coreHost } from "#execution/core-host.js";

import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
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

export function isPlainJsonSchema(schema: object): boolean {
  return plainJsonSchemas.has(schema);
}

export function markPlainJsonSchema(schema: object): void {
  plainJsonSchemas.add(schema);
}

const RAW_JSON_SCHEMA_VALIDATOR_HELP =
  "Use a Standard Schema (such as Zod 4), use full `eve`, or register CoreHost.rawJsonSchemaValidator.";

export function assertRawJsonSchemaValidator(
  schema: ToolSchema | null | undefined,
  subject: string,
): void {
  if (
    schema !== undefined &&
    schema !== null &&
    plainJsonSchemas.has(schema) &&
    coreHost().rawJsonSchemaValidator === undefined
  ) {
    throw new Error(
      `${subject} uses a raw JSON Schema, which requires a JSON Schema validator at runtime. ${RAW_JSON_SCHEMA_VALIDATOR_HELP}`,
    );
  }
}

export const UNSPECIFIED_INPUT_SCHEMA: ToolSchema = {
  "~standard": {
    jsonSchema: { input: () => ({}), output: () => ({}) },
    validate: (value: unknown) => ({ value }),
    vendor: "eve",
    version: 1,
  },
};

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
  let compiled: ValidateFn | undefined;
  return (value) => {
    const factory = coreHost().rawJsonSchemaValidator;
    if (factory === undefined) {
      throw new Error(
        `Validating a raw JSON Schema requires CoreHost.rawJsonSchemaValidator. ${RAW_JSON_SCHEMA_VALIDATOR_HELP}`,
      );
    }
    compiled ??= factory(schema, check);
    return compiled(value);
  };
}
