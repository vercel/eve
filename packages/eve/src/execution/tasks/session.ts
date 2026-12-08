import { answerFromText } from "#channel/resolve-text.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import { getBlockingWorkflowToolRuns } from "#execution/tools/workflow/runs.js";
import { taskToolResult, type TaskToolCall } from "#execution/tasks/calls.js";
import { renderTaskCancelResult, renderUnknownCancelTaskError } from "#execution/tasks/render.js";
import { cancelTasksStep, type TaskRunMessage } from "#execution/tasks/steps.js";
import {
  readTaskTable,
  taskCancelResult,
  tasksAwaitingPerson,
  unsettledResponseInteractionIds,
  workingTasks,
  type TaskCancelReason,
  type TaskRecord,
  type TaskTable,
} from "#execution/tasks/table.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { readAnswerText } from "#internal/input-text.js";
import { isSteeringDelivery, type SteeringTurn } from "#kernel/admission.js";
import { promptQueueHead } from "#protocol/session-projection/reader.js";
import { TASK_CANCEL_TOOL_NAME, UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import type { RuntimeActionResult } from "#shared/action-types.js";

export function isTaskRunMessage(message: WorkflowToolRunMessage): message is TaskRunMessage {
  if (message.from.taskId === undefined) return false;
  return (
    message.kind === "started" ||
    message.kind === "reply" ||
    message.kind === "usage" ||
    message.kind === "outcome"
  );
}

export function sessionTaskTable(cursor: SessionStateCursor): TaskTable {
  return readTaskTable(cursor.sessionState.snapshot.session.state);
}

export async function cancelWorkingTasks(
  cursor: SessionStateCursor,
  reason: Exclude<TaskCancelReason, "superseded-by-message" | "task-cancel">,
  options: { readonly turnCalls?: boolean } = {},
): Promise<void> {
  const taskIds = workingTasks(sessionTaskTable(cursor)).map((record) => record.id);
  const turnCalls = options.turnCalls === true && mayWaitOnWorkflowToolRuns(cursor);
  if (taskIds.length === 0 && !turnCalls) return;
  await cursor.advance((state) => cancelTasksStep({ ...state, reason, taskIds, turnCalls }));
}

export function canSupersedeWaitingTasks(
  delivery: DeliverHookPayload,
  serializedContext: Record<string, unknown>,
  turn: SteeringTurn,
): boolean {
  if (!delivery.payloads.some((payload) => payload.message !== undefined)) return false;
  return (
    !hasDelegatedSessionContext(serializedContext) &&
    !(delivery.deliveryMetadata ?? []).some((metadata) => metadata.hook !== undefined) &&
    isSteeringDelivery(delivery, turn, { heldOnPerson: true })
  );
}

export function shouldSupersedeWaitingTasks(
  cursor: SessionStateCursor,
  delivery: DeliverHookPayload,
  turn: SteeringTurn,
  options: { readonly introducedBefore?: number } = {},
): boolean {
  if (!canSupersedeWaitingTasks(delivery, cursor.serializedContext, turn)) return false;
  const session = readDurableSession(cursor.sessionState);
  const view = storedProjection(session.state).view;
  const responded = unsettledResponseInteractionIds(view);
  const head = promptQueueHead(view, (id) => responded.has(id));
  const hasNonMatchingMessage = delivery.payloads.some((payload) => {
    if (payload.message === undefined) return false;
    if ((payload.answers?.length ?? 0) === 0 && head !== undefined) {
      const text = readAnswerText(payload);
      if (text !== undefined && answerFromText(text, head) !== undefined) return false;
    }
    return true;
  });
  if (!hasNonMatchingMessage) return false;
  const excludeDeliveryIds = new Set(
    (delivery.deliveryMetadata ?? []).map((metadata) => metadata.deliveryId),
  );
  return (
    tasksAwaitingPerson(view, readTaskTable(session.state), {
      excludeDeliveryIds,
      introducedBefore: options.introducedBefore,
    }).length > 0
  );
}

export function formatSupersededTasksContext(waiting: readonly TaskRecord[]): string {
  const list = waiting.map((task) => `${task.name} (${task.id})`).join(", ");
  return waiting.length === 1
    ? `Subagent task ${list} was stopped because its pending request went unanswered when the user sent a new message. If the new message still needs that work, start a new subagent task.`
    : `Subagent tasks ${list} were stopped because their pending requests went unanswered when the user sent a new message. If the new message still needs that work, start new subagent tasks.`;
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
