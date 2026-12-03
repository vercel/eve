import type { JsonObject } from "#shared/json.js";
import { defineJsonSchema, type ToolSchema } from "#tools/schema.js";

export function callableJsonSchema<T = unknown>(schema: JsonObject): ToolSchema<T> {
  return Object.assign(() => {}, {
    "~standard": defineJsonSchema<T>(schema)["~standard"],
  });
}
