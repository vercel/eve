import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { TASK_WAIT_DESCRIPTION, taskWaitInputSchema } from "#execution/tasks/render.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";

export const taskWaitTool: HarnessToolDefinition = {
  frameworkTool: true,
  description: TASK_WAIT_DESCRIPTION,
  frameworkAction: "task-wait",
  inputSchema: taskWaitInputSchema(false),
  name: TASK_WAIT_TOOL_NAME,
};
