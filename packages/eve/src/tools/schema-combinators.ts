import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import {
  defineJsonSchema,
  isPlainJsonSchema,
  markPlainJsonSchema,
  serializeInputSchema,
  type ToolSchema,
} from "#tools/schema.js";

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
  markPlainJsonSchema(refined);
  return refined;
}

export function guardSchema(
  schema: unknown,
  check: (value: unknown) => StandardSchemaV1.FailureResult | undefined,
): ToolSchema {
  const base = schema as StandardSchemaV1;
  const guarded = {
    "~standard": {
      ...base["~standard"],
      validate: async (value: unknown) => check(value) ?? (await base["~standard"].validate(value)),
    },
  } as ToolSchema;
  if (typeof schema === "object" && schema !== null && isPlainJsonSchema(schema)) {
    markPlainJsonSchema(guarded);
  }
  return guarded;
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
  if (isPlainJsonSchema(schema)) markPlainJsonSchema(extended);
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
