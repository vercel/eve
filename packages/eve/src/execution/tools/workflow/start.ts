import {
  executeRunHookToken,
  taskRunHookToken,
} from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolRunAddress,
  WorkflowToolRunInput,
} from "#execution/tools/workflow/types.js";

export type StartWorkflowToolRun = (
  input: Omit<WorkflowToolRunInput, "hookToken"> & { readonly hookToken?: string },
) => Promise<WorkflowToolRunAddress>;

export function workflowToolRunHookToken(input: Omit<WorkflowToolRunInput, "hookToken">): string {
  return input.entry.entryPoint === "execute"
    ? executeRunHookToken(input.session.id, input.session.turn.id, input.callId)
    : taskRunHookToken(input.session.id, input.entry.taskId);
}
