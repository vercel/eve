import { asSchema } from "ai";

import { assertNoOwnTaskIdInput } from "#internal/authored-guards.js";
import { parseJsonObject } from "#shared/json.js";
import { getStandardSchemaProperties, readJsonSchemaEmitter } from "#shared/schema-emission.js";
import type { ToolSchemaSource } from "#tools/schema.js";

export { assertNoOwnTaskIdInput };

export function normalizeLegacyZodInputSchema(source: ToolSchemaSource): ToolSchemaSource {
  const standard = getStandardSchemaProperties(source);
  if (
    standard === undefined ||
    standard.vendor !== "zod" ||
    readJsonSchemaEmitter(standard, "input") !== undefined
  ) {
    return source;
  }
  const schema = asSchema(source as Parameters<typeof asSchema>[0]);
  const { $schema: _schemaVersion, ...canonical } = parseJsonObject(schema.jsonSchema);
  return canonical;
}
