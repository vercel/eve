import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import { getBlockingWorkflowToolRuns } from "#execution/core/workflow-tool-runs.js";
import { taskToolResult, type TaskToolCall } from "#protocol/task-calls.js";
import { renderTaskCancelResult, renderUnknownCancelTaskError } from "#execution/tasks/render.js";
import { sessionTaskTable } from "#execution/tasks/session.js";
import { cancelTasksStep, retireIdleTasksStep } from "#hosts/workflow/tools/task-runs.js";
import {
  idleTasks,
  taskCancelResult,
  workingTasks,
  type TaskCancelReason,
} from "#execution/tasks/table.js";
import { TASK_CANCEL_TOOL_NAME, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import type { RuntimeActionResult } from "#shared/action-types.js";

export async function cancelWorkingTasks(
  cursor: SessionStateCursor,
  reason: Exclude<TaskCancelReason, "deployment-handoff" | "superseded-by-message" | "task-cancel">,
  options: { readonly turnCalls?: boolean } = {},
): Promise<void> {
  const taskIds = workingTasks(sessionTaskTable(cursor)).map((record) => record.id);
  const turnCalls = options.turnCalls === true && mayWaitOnWorkflowToolRuns(cursor);
  if (taskIds.length === 0 && !turnCalls) return;
  await cursor.advance((state) => cancelTasksStep({ ...state, reason, taskIds, turnCalls }));
}

export async function retireIdleTasks(cursor: SessionStateCursor): Promise<void> {
  if (idleTasks(sessionTaskTable(cursor)).length === 0) return;
  await cursor.advance(retireIdleTasksStep);
}

function mayWaitOnWorkflowToolRuns(cursor: SessionStateCursor): boolean {
  try {
    return getBlockingWorkflowToolRuns(cursor.sessionState.snapshot?.session?.state).length > 0;
  } catch {
    return true;
  }
}

export async function answerTaskCancel(
  cursor: SessionStateCursor,
  call: Extract<TaskToolCall, { readonly kind: typeof TASK_CANCEL_TOOL_NAME }>,
): Promise<RuntimeActionResult> {
  const result = taskCancelResult(sessionTaskTable(cursor), call.taskId);
  if (result === undefined) {
    const error = {
      code: UNKNOWN_TASK_CODE,
      message: renderUnknownCancelTaskError(call.taskId),
    };
    return { ...taskToolResult(call.callId, TASK_CANCEL_TOOL_NAME, error), isError: true };
  }
  if (result.status === "cancelled") {
    await cursor.advance((state) =>
      cancelTasksStep({ ...state, reason: "task-cancel", taskIds: [call.taskId] }),
    );
  }
  return taskToolResult(
    call.callId,
    TASK_CANCEL_TOOL_NAME,
    renderTaskCancelResult(call.taskId, result),
  );
}
