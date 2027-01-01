import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { defineJsonSchema, type ToolSchema } from "#tools/schema.js";

export function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { properties, required: [...required], type: "object" };
}

function projectKnown(schema: unknown, value: unknown, source?: unknown): unknown {
  if (Array.isArray(value) && isObject(schema) && isObject(schema.items)) {
    if (
      source === undefined &&
      typeof schema.maxItems === "number" &&
      value.length > schema.maxItems
    ) {
      return value;
    }
    const srcArr = Array.isArray(source) ? source : undefined;
    return value.map((item, index) => projectKnown(schema.items, item, srcArr?.[index]));
  }
  if (!isObject(value) || !isObject(schema) || !isObject(schema.properties)) return value;
  const out: Record<string, unknown> = source !== undefined ? { ...value } : {};
  const srcObj = isObject(source) ? source : undefined;
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (srcObj !== undefined) {
      if (Object.hasOwn(out, key)) out[key] = projectKnown(prop, out[key], srcObj[key]);
      else if (Object.hasOwn(srcObj, key) && srcObj[key] === undefined) out[key] = undefined;
    } else if (Object.hasOwn(value, key) && value[key] !== undefined) {
      out[key] = projectKnown(prop, value[key]);
    }
  }
  return out;
}

export function builtinJsonSchema(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
): ToolSchema {
  const base = defineJsonSchema(schema, check);
  const emit = (): Record<string, unknown> => ({ ...structuredClone(schema) });
  const finish = <T extends { readonly issues?: readonly unknown[]; readonly value?: unknown }>(
    value: unknown,
    resolved: T,
  ) =>
    resolved.issues === undefined
      ? { value: projectKnown(schema, resolved.value, value) }
      : resolved;
  return {
    "~standard": {
      jsonSchema: { input: emit, output: emit },
      validate: (value) => {
        const result = base["~standard"].validate(projectKnown(schema, value));
        return result instanceof Promise
          ? result.then((resolved) => finish(value, resolved))
          : finish(value, result);
      },
      vendor: "eve",
      version: 1,
    },
  };
}
