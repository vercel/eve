import { frameworkTool, interactionOnly } from "#tools/provided/framework-tool.js";
import { toInterruptibleModelOutput } from "#tools/provided/interrupted.js";
import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";
import {
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
  SLEEP_OUTPUT_SCHEMA_DATA,
  SLEEP_SCHEMA,
  SLEEP_TOOL_DESCRIPTION,
} from "#tools/schema.js";
import { defineWorkflowTool, type WorkflowExecuteToolDefinition } from "#public/tools/index.js";

export type { SleepToolInput, SleepToolOutput };

const SLEEP_INPUT_SCHEMA = defineJsonSchema<SleepToolInput>(SLEEP_SCHEMA);

const SLEEP_OUTPUT_SCHEMA = defineJsonSchema<SleepToolOutput>(SLEEP_OUTPUT_SCHEMA_DATA);

const browserSleepExecute = interactionOnly(async (): Promise<SleepToolOutput> => {
  throw new Error(
    'The "sleep" workflow executor requires the eve Workflow runtime; pass sleep to createAgent() in browser bundles.',
  );
});

export const sleep: WorkflowExecuteToolDefinition<SleepToolInput, SleepToolOutput> = Object.assign(
  frameworkTool(
    defineWorkflowTool({
      description: SLEEP_TOOL_DESCRIPTION,
      execute: browserSleepExecute,
      inputSchema: SLEEP_INPUT_SCHEMA,
      outputSchema: SLEEP_OUTPUT_SCHEMA,
      toModelOutput: toInterruptibleModelOutput,
    }),
  ),
  { [PORTABLE_BUILTIN_TOOL]: "sleep" as const },
);
