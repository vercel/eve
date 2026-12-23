import { defineResumableTool, SLEEP_SPEC } from "#public/internal/index.js";
import type { ToolDefinition } from "#public/tools/index.js";
import { toInterruptibleModelOutput, type InterruptedOutput } from "#tools/provided/interrupted.js";
import {
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
  SLEEP_OUTPUT_SCHEMA_DATA,
  SLEEP_SCHEMA,
  SLEEP_TOOL_DESCRIPTION,
} from "#tools/schema.js";
import { frameworkTool, interactionOnly } from "./framework-tool.js";

/** Input to the `sleep` tool: how many seconds to wait. */
export interface SleepToolInput {
  seconds: number;
}

/**
 * Result of the `sleep` tool: the seconds waited, or an interruption when a new message ended the
 * wait early.
 */
export type SleepToolOutput = { waitedSeconds: number } | InterruptedOutput;

export const SLEEP_INPUT_SCHEMA = defineJsonSchema<SleepToolInput>(SLEEP_SCHEMA);

const SLEEP_OUTPUT_SCHEMA = defineJsonSchema<SleepToolOutput>(SLEEP_OUTPUT_SCHEMA_DATA);

/**
 * Defines the opt-in durable `sleep` tool.
 *
 * Export it from `agent/tools/sleep.ts`:
 *
 * ```ts
 * import { sleep } from "eve/tools/sleep";
 *
 * export default sleep;
 * ```
 *
 * Each call runs as a durable workflow, so the wait does not hold an
 * application runtime open. A new message ends the wait early.
 */
export const sleep: ToolDefinition<SleepToolInput, SleepToolOutput> = Object.assign(
  frameworkTool(
    defineResumableTool<SleepToolInput, { readonly seconds: number }, SleepToolOutput>({
      builtinId: "eve:sleep",
      description: SLEEP_TOOL_DESCRIPTION,
      inputSchema: SLEEP_INPUT_SCHEMA,
      onSteer: "cancel",
      outputSchema: SLEEP_OUTPUT_SCHEMA,
      toModelOutput: toInterruptibleModelOutput,
      ...SLEEP_SPEC,
    }),
  ),
  {
    execute: interactionOnly(async (): Promise<SleepToolOutput> => {
      throw new Error('The "sleep" tool requires the eve runtime.');
    }),
    [PORTABLE_BUILTIN_TOOL]: "sleep" as const,
  },
);
