import { TASK_ID_INPUT_DESCRIPTION } from "#execution/tasks/render.js";
import { TASK_ID_INPUT } from "#protocol/task-tools.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { AgentSessionOptions } from "#tools/workflow-definition.js";
import { defineJsonSchema } from "#tools/schema.js";

export function programCallOutputSchema(
  programCall: boolean | undefined,
  input: unknown,
): JsonObject | undefined {
  if (programCall !== true || !isObject(input)) return undefined;
  const raw = Reflect.get(input, "outputSchema");
  return isObject(raw) ? (raw as JsonObject) : undefined;
}

/** The model's input to an agent tool. */
export interface AgentToolInput {
  readonly message: string;
  readonly taskId?: string;
}

/** The model's input to an `agent({ models })` tool. */
export interface AgentModelsToolInput extends AgentToolInput {
  /** Model key, AI Gateway model ID, or model name for a new task. */
  readonly model?: string;
  /** Reasoning effort for a new task when configured with open-ended model selection. */
  readonly reasoning?: Exclude<NonNullable<AgentSessionOptions["reasoning"]>, "provider-default">;
}

export const AGENT_TOOL_NAME = "agent";

export const AGENT_TOOL_DESCRIPTION = [
  "Delegate an independent, self-contained subtask to a fresh copy of yourself sharing your tools and sandbox.",
  "Prefer doing routine file reads, targeted edits, and test runs directly; delegate only when isolated exploration or genuinely independent work saves effort.",
  "Specify the goal, expected output, and whether it may edit files (if so, give it a non-overlapping scope).",
].join(" ");

export const SUBAGENT_TOOL_INPUT_SCHEMA = defineJsonSchema<Pick<AgentToolInput, "message">>({
  type: "object",
  properties: {
    message: {
      type: "string",
      description: "Self-contained instructions for the agent.",
    },
  },
  required: ["message"],
  additionalProperties: false,
});

export const AGENT_TOOL_INPUT_SCHEMA = defineJsonSchema<AgentToolInput>({
  type: "object",
  properties: {
    message: {
      type: "string",
      description: "Self-contained instructions for the agent.",
    },
    [TASK_ID_INPUT]: {
      type: "string",
      description: TASK_ID_INPUT_DESCRIPTION,
    },
  },
  required: ["message"],
  additionalProperties: false,
});
