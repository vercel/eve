import { frameworkTool, interactionOnly } from "#tools/provided/framework-tool.js";
import { toInterruptibleModelOutput } from "#tools/provided/interrupted.js";
import type { SleepToolInput, SleepToolOptions, SleepToolOutput } from "#tools/provided/sleep.js";
import {
  createSleepDescription,
  createSleepSchema,
  defineJsonSchema,
  PORTABLE_BUILTIN_TOOL,
  PORTABLE_SLEEP_MAX_SECONDS,
  SLEEP_OUTPUT_SCHEMA_DATA,
  SLEEP_SCHEMA,
  SLEEP_TOOL_DESCRIPTION,
  validateMaxSleepSeconds,
} from "#tools/schema.js";
import { defineWorkflowTool, type WorkflowExecuteToolDefinition } from "#public/tools/index.js";

export type { SleepToolInput, SleepToolOptions, SleepToolOutput };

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

export function createSleep(
  options: SleepToolOptions = {},
): WorkflowExecuteToolDefinition<SleepToolInput, SleepToolOutput> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("createSleep options must be an object.");
  }
  const unknownKeys = Object.keys(options).filter((key) => key !== "maxSeconds");
  if (unknownKeys.length > 0) {
    throw new TypeError(`createSleep options do not support ${unknownKeys.join(", ")}.`);
  }
  if (options.maxSeconds === undefined) return sleep;
  const maxSeconds = validateMaxSleepSeconds(options.maxSeconds);
  return Object.assign(
    frameworkTool(
      defineWorkflowTool({
        description: createSleepDescription(maxSeconds),
        execute: browserSleepExecute,
        inputSchema: defineJsonSchema<SleepToolInput>(createSleepSchema(maxSeconds)),
        outputSchema: SLEEP_OUTPUT_SCHEMA,
        toModelOutput: toInterruptibleModelOutput,
      }),
    ),
    {
      [PORTABLE_BUILTIN_TOOL]: "sleep" as const,
      [PORTABLE_SLEEP_MAX_SECONDS]: maxSeconds,
    },
  );
}
