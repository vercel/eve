import type { ToolModelOutput } from "#public/tools/index.js";
import { toInterruptibleToolModelOutput } from "#tools/schema.js";

/** What a provided tool returns when a new message stops it early. */
export interface InterruptedOutput {
  readonly interrupted: true;
}

/** The model sees an interrupted call as text and every other output as JSON, as it would by default. */
export function toInterruptibleModelOutput(output: object): ToolModelOutput {
  return toInterruptibleToolModelOutput(output);
}

export const INTERRUPTED_OUTPUT_SCHEMA = {
  type: "object",
  properties: { interrupted: { type: "boolean", const: true } },
  required: ["interrupted"],
  additionalProperties: false,
} as const;
