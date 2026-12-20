import { providedWorkflowTools } from "#hosts/runtime/provided-workflow-tools.js";
import { defineWorkflowTool, type WorkflowExecuteToolDefinition } from "#public/tools/index.js";
import {
  INTERRUPTED_OUTPUT_SCHEMA,
  toInterruptibleModelOutput,
  type InterruptedOutput,
} from "#tools/provided/interrupted.js";
import { defineJsonSchema, SLEEP_STRICT_SCHEMA, SLEEP_TOOL_DESCRIPTION } from "#tools/schema.js";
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

export const SLEEP_INPUT_SCHEMA = defineJsonSchema<SleepToolInput>(SLEEP_STRICT_SCHEMA);

const SLEEP_OUTPUT_SCHEMA = defineJsonSchema<SleepToolOutput>({
  oneOf: [
    {
      additionalProperties: false,
      properties: { waitedSeconds: { exclusiveMinimum: 0, type: "number" } },
      required: ["waitedSeconds"],
      type: "object",
    },
    INTERRUPTED_OUTPUT_SCHEMA,
  ],
});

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
export const sleep: WorkflowExecuteToolDefinition<SleepToolInput, SleepToolOutput> = frameworkTool(
  defineWorkflowTool({
    description: SLEEP_TOOL_DESCRIPTION,
    execute: interactionOnly(providedWorkflowTools.sleep),
    inputSchema: SLEEP_INPUT_SCHEMA,
    outputSchema: SLEEP_OUTPUT_SCHEMA,
    toModelOutput: toInterruptibleModelOutput,
  }),
);
