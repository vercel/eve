import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { TASK_WAIT_DESCRIPTION, TASK_WAIT_TIMEOUT_DESCRIPTION } from "#execution/tasks/render.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { defineJsonSchema } from "#tools/schema.js";

export interface TaskWaitInput {
  readonly timeoutSeconds?: number;
}

export const taskWaitTool = createTaskWaitTool(TASK_WAIT_TIMEOUT_DESCRIPTION);
export const cacheAwareTaskWaitTool = createTaskWaitTool(
  "Optional max wait in seconds (default 1800, no upper limit). Follow the prompt cache guidance when choosing a timeout; don't poll rapidly.",
);

function createTaskWaitTool(description: string): HarnessToolDefinition {
  return {
    frameworkTool: true,
    description: TASK_WAIT_DESCRIPTION,
    frameworkAction: "task-wait",
    inputSchema: defineJsonSchema<TaskWaitInput>({
      type: "object",
      properties: {
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          description,
        },
      },
      additionalProperties: false,
    }),
    name: TASK_WAIT_TOOL_NAME,
  };
}
