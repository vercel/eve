import { defineResumableTool, SLEEP_SPEC } from "#public/internal/index.js";
import type { ToolDefinition } from "#public/tools/index.js";
import { toInterruptibleModelOutput, type InterruptedOutput } from "#tools/provided/interrupted.js";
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
import { frameworkTool, interactionOnly } from "./framework-tool.js";

/** Options for {@link createSleep}. */
export interface SleepToolOptions {
  /** Maximum duration in seconds that a single `sleep` call may wait. */
  readonly maxSeconds?: number;
}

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

function buildSleepTool(maxSeconds?: number): ToolDefinition<SleepToolInput, SleepToolOutput> {
  return Object.assign(
    frameworkTool(
      defineResumableTool<SleepToolInput, { readonly seconds: number }, SleepToolOutput>({
        builtinId: "eve:sleep",
        description:
          maxSeconds === undefined ? SLEEP_TOOL_DESCRIPTION : createSleepDescription(maxSeconds),
        inputSchema:
          maxSeconds === undefined
            ? SLEEP_INPUT_SCHEMA
            : defineJsonSchema<SleepToolInput>(createSleepSchema(maxSeconds)),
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
      ...(maxSeconds !== undefined && { [PORTABLE_SLEEP_MAX_SECONDS]: maxSeconds }),
    },
  );
}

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
export const sleep: ToolDefinition<SleepToolInput, SleepToolOutput> = buildSleepTool();

/**
 * Defines a durable `sleep` tool with optional configuration such as a per-call `maxSeconds` cap.
 */
export function createSleep(
  options: SleepToolOptions = {},
): ToolDefinition<SleepToolInput, SleepToolOutput> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("createSleep options must be an object.");
  }
  const unknownKeys = Object.keys(options).filter((key) => key !== "maxSeconds");
  if (unknownKeys.length > 0) {
    throw new TypeError(`createSleep options do not support ${unknownKeys.join(", ")}.`);
  }
  if (options.maxSeconds === undefined) return sleep;
  return buildSleepTool(validateMaxSleepSeconds(options.maxSeconds));
}
