import type { FlexibleSchema, JSONSchema7, Schema } from "ai";

import type { StandardJSONSchemaV1, StandardSchemaV1 } from "#shared/standard-schema.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";
import {
  emitJsonSchema,
  getStandardSchemaProperties,
  type SchemaDirection,
  type SchemaResult,
  type ToolSchemaSource,
} from "#shared/schema-emission.js";

export { serializeOutputSchema, type ToolSchemaSource } from "#shared/schema-emission.js";

/**
 * eve-owned schema contract for tool input and output schemas: a Standard
 * Schema validator that can also emit JSON Schema. Author schemas (Zod,
 * Valibot, ArkType) implement it directly; plain JSON Schema data is lowered
 * onto it by {@link defineJsonSchema}.
 */
export type ToolSchema<Input = unknown, Output = Input> = StandardSchemaV1<Input, Output> &
  StandardJSONSchemaV1<Input, Output>;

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

export const UNSPECIFIED_INPUT_SCHEMA: ToolSchema = {
  "~standard": {
    jsonSchema: { input: () => ({}), output: () => ({}) },
    validate: (value: unknown) => ({ value }),
    vendor: "eve",
    version: 1,
  },
};

const AI_SDK_SCHEMA = Symbol.for("vercel.ai.schema");

const modelSchemaCache: Record<SchemaDirection, WeakMap<object, Schema>> = {
  input: new WeakMap(),
  output: new WeakMap(),
};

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
  const cache = modelSchemaCache[direction];
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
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
      if (result.issues === undefined) return { success: true as const, value: result.value };
      const { TypeValidationError } = await import("ai");
      return {
        success: false as const,
        error: new TypeValidationError({ value, cause: result.issues }),
      };
    },
  };
  const result = lowered as Schema;
  cache.set(source, result);
  return result;
}

function isAiSdkSchema(value: unknown): value is Schema {
  return isObject(value) && Reflect.get(value, AI_SDK_SCHEMA) === true;
}

export function resolveModelSchema(
  schema: FlexibleSchema | undefined,
  direction: SchemaDirection,
): Schema | undefined {
  if (schema === undefined || schema === null) return undefined;
  const lowered = toModelSchema(schema, direction);
  const resolved = typeof lowered === "function" ? toModelSchema(lowered(), direction) : lowered;
  if (isAiSdkSchema(resolved)) return resolved;
  throw new TypeError("Expected a Standard Schema, AI SDK Schema, or LazySchema.");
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
  return emitJsonSchema(source, direction);
}

export const PORTABLE_BUILTIN_TOOL = Symbol.for("eve.portable-builtin-tool");
export const PORTABLE_SLEEP_MAX_SECONDS = Symbol.for("eve.portable-sleep-max-seconds");

export const ASK_QUESTION_TOOL_DESCRIPTION =
  'Ask the user a question and wait for the answer. Use this only when you cannot make good progress without the user\'s input: to choose between materially different approaches, fill in a missing requirement, or confirm something risky or irreversible. Do not ask for information you can find with your other tools, and do not ask the user to confirm routine steps.\n\nUsage:\n- Ask one focused question that includes the context needed to answer it.\n- For a decision, offer 2-3 mutually exclusive options. Put the option you recommend first and end its label with "(Recommended)".\n- Do not add an "Other" option; the user can always type their own answer.\n- The result\'s `answer` is the chosen option\'s label or the user\'s own words.\n- If the question stopped early because a new message arrived, respond to that message instead.\n- If the status is "unavailable", no one can answer in this session; continue with your best judgment and state the assumption you made.';

export const MAX_SLEEP_SECONDS = 9_007_199_254_740;
export const SLEEP_TOOL_DESCRIPTION =
  "Wait for a specified amount of time before continuing. Use this when a process or condition needs time to change before it is useful to check its progress or status again.";

export function validateMaxSleepSeconds(maxSeconds: number): number {
  if (
    typeof maxSeconds !== "number" ||
    !Number.isFinite(maxSeconds) ||
    maxSeconds <= 0 ||
    maxSeconds > MAX_SLEEP_SECONDS
  ) {
    throw new RangeError(
      `maxSeconds must be a finite number greater than 0 and at most ${MAX_SLEEP_SECONDS}.`,
    );
  }
  return maxSeconds;
}

export function createSleepDescription(maxSeconds: number): string {
  const limit =
    maxSeconds >= 60 && maxSeconds % 60 === 0
      ? `${maxSeconds / 60} ${maxSeconds === 60 ? "minute" : "minutes"}`
      : `${maxSeconds} ${maxSeconds === 1 ? "second" : "seconds"}`;
  return `${SLEEP_TOOL_DESCRIPTION} One call waits at most ${limit}; call it again to wait longer.`;
}

export function createSleepSchema(maxSeconds = MAX_SLEEP_SECONDS): JsonObject {
  return strictObj(
    {
      seconds: {
        description:
          maxSeconds === MAX_SLEEP_SECONDS
            ? "How long to wait, in seconds."
            : `How long to wait, in seconds, up to ${maxSeconds}.`,
        exclusiveMinimum: 0,
        maximum: maxSeconds,
        type: "number",
      },
    },
    ["seconds"],
  );
}

export const INTERRUPTED_TOOL_MODEL_TEXT =
  "Interrupted: the user sent a new message. Respond to that message instead.";

export const toInterruptibleToolModelOutput = (
  output: unknown,
):
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "json"; readonly value: unknown } =>
  isObject(output) && output.interrupted === true
    ? { type: "text", value: INTERRUPTED_TOOL_MODEL_TEXT }
    : { type: "json", value: output };

export const sleepDurationMs = (seconds: number): number => Math.ceil(seconds * 1_000);

const strictObj = (properties: JsonObject, required?: readonly string[]): JsonObject => ({
  additionalProperties: false,
  properties,
  ...(required && { required }),
  type: "object",
});

export const ASK_QUESTION_SCHEMA: JsonObject = /*#__PURE__*/ strictObj(
  {
    options: {
      description:
        'Two or three mutually exclusive choices, recommended option first. Omit for an open-ended question. Never include an "Other" option.',
      items: /*#__PURE__*/ strictObj(
        {
          description: {
            description: "One short sentence on the impact or tradeoff of choosing this option.",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
          id: {
            description:
              "Optional stable identifier returned as the answer when this option is chosen. Defaults to the option's label.",
            maxLength: 80,
            minLength: 1,
            type: "string",
          },
          label: {
            description: "User-facing label, 1-5 words.",
            maxLength: 80,
            minLength: 1,
            type: "string",
          },
        },
        ["description", "label"],
      ),
      maxItems: 3,
      minItems: 2,
      type: "array",
    },
    question: {
      description: "The question to show the user, with the context needed to answer it.",
      maxLength: 2000,
      minLength: 1,
      type: "string",
    },
  },
  ["question"],
);

export const INTERRUPTED_OUTPUT_SCHEMA_DATA: JsonObject = /*#__PURE__*/ strictObj(
  { interrupted: { const: true, type: "boolean" } },
  ["interrupted"],
);

export const ASK_QUESTION_OUTPUT_SCHEMA_DATA: JsonObject = {
  oneOf: [
    /*#__PURE__*/ strictObj(
      {
        answer: {
          description:
            "The chosen option's id (or label when no id was set), or the user's own words.",
          type: "string",
        },
        status: { const: "answered", type: "string" },
      },
      ["answer", "status"],
    ),
    INTERRUPTED_OUTPUT_SCHEMA_DATA,
    /*#__PURE__*/ strictObj({ status: { const: "expired", type: "string" } }, ["status"]),
    /*#__PURE__*/ strictObj({ status: { const: "unavailable", type: "string" } }, ["status"]),
  ],
};

export const SLEEP_SCHEMA: JsonObject = /*#__PURE__*/ createSleepSchema(MAX_SLEEP_SECONDS);

export const SLEEP_OUTPUT_SCHEMA_DATA: JsonObject = {
  oneOf: [
    /*#__PURE__*/ strictObj({ waitedSeconds: { exclusiveMinimum: 0, type: "number" } }, [
      "waitedSeconds",
    ]),
    INTERRUPTED_OUTPUT_SCHEMA_DATA,
  ],
};
