import { defineJsonSchema, markPlainJsonSchema, type ToolSchema } from "#tools/schema.js";

export function prepareJsonSchema<T = unknown>(
  schema: Parameters<typeof defineJsonSchema>[0],
  prepare: (value: unknown) => unknown,
): ToolSchema<T> {
  const base = defineJsonSchema<T>(schema);
  const prepared = {
    "~standard": {
      ...base["~standard"],
      validate: (value: unknown) => base["~standard"].validate(prepare(value)),
    },
  } as ToolSchema<T>;
  markPlainJsonSchema(prepared);
  return prepared;
}
