import { observeToolOutput } from "#tool-stubs/execute.js";

import {
  appendTaskContext as appendCoreTaskContext,
  commitCallEntry,
  commitTask,
  workingTaskIds,
  type CommittedCallEntry,
  type ToolModelOutputContextFactory,
  type WorkflowCall,
} from "#execution/core/background-tasks.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type {
  BackgroundTaskOutputProjector,
  HarnessSession,
  HarnessToolLookup,
  HarnessToolMap,
} from "#harness/types.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { taskCancelTool } from "#tools/provided/task-cancel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

export {
  commitCallEntry,
  commitTask,
  workingTaskIds,
  type CommittedCallEntry,
  type ToolModelOutputContextFactory,
  type WorkflowCall,
};

export function isTaskTool(definition: HarnessToolDefinition | undefined): boolean {
  return (
    definition?.frameworkAction === "task-wait" || definition?.frameworkAction === "task-cancel"
  );
}

export function isWorkflowTool(definition: HarnessToolDefinition | undefined): boolean {
  return definition?.workflowId !== undefined || isTaskTool(definition);
}

export function withTaskTools(tools: HarnessToolMap): HarnessToolMap {
  return new Map([
    ...tools,
    [TASK_WAIT_TOOL_NAME, taskWaitTool],
    [TASK_CANCEL_TOOL_NAME, taskCancelTool],
  ]);
}

export async function appendTaskContext(input: {
  readonly messages: readonly HarnessModelMessage[];
  readonly outputContext: ToolModelOutputContextFactory;
  readonly projectOutput?: BackgroundTaskOutputProjector;
  readonly session: HarnessSession;
  readonly tools: HarnessToolLookup | (() => Promise<HarnessToolLookup>);
}): Promise<{
  readonly messages: readonly HarnessModelMessage[];
  readonly session: HarnessSession;
}> {
  return await appendCoreTaskContext({ ...input, observeOutput: observeToolOutput });
}
