import { asSchema } from "ai";

import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { getStandardSchemaProperties, readJsonSchemaEmitter } from "#shared/schema-emission.js";
import type { ToolSchemaSource } from "#tools/schema.js";

const TASK_ID_INPUT = "taskId";

export function assertNoOwnTaskIdInput(inputSchema: JsonObject | null, message: string): void {
  const properties = inputSchema?.properties;
  if (!isObject(properties) || !(TASK_ID_INPUT in properties)) return;
  throw new Error(
    `${message} inputSchema declares "${TASK_ID_INPUT}", which eve adds to a serve tool's model input to send a call to a running task. Rename the field.`,
  );
}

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
