import type { DeliverHookPayload } from "#channel/types.js";
import { pendingSessionEnd } from "#definitions/continuation.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import type { TaskWaitResult } from "#protocol/task-calls.js";
import {
  readTaskTable,
  taskWaitResult,
  type TaskRecord,
  type TaskTable,
} from "#execution/tasks/table.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { isSteeringDelivery, type SteeringTurn } from "#kernel/admission.js";

export type TaskRunMessage = Extract<
  WorkflowToolRunMessage,
  { readonly kind: "outcome" | "reply" | "started" | "usage" }
>;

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

export function sessionTaskWaitResult(
  cursor: SessionStateCursor,
  wake: { readonly interrupted: boolean; readonly timedOut: boolean },
): TaskWaitResult | undefined {
  const session = readDurableSession(cursor.sessionState);
  return taskWaitResult(storedProjection(session.state).view, readTaskTable(session.state), wake);
}

export function canSupersedeWaitingTasks(
  delivery: DeliverHookPayload,
  serializedContext: Record<string, unknown>,
  turn: SteeringTurn,
): boolean {
  if (!delivery.payloads.some((payload) => payload.message !== undefined)) return false;
  return (
    pendingSessionEnd(serializedContext) === undefined &&
    !hasDelegatedSessionContext(serializedContext) &&
    !(delivery.deliveryMetadata ?? []).some((metadata) => metadata.hook !== undefined) &&
    isSteeringDelivery(delivery, turn, { heldOnPerson: true })
  );
}

export function formatSupersededTasksContext(waiting: readonly TaskRecord[]): string {
  const list = waiting.map((task) => `${task.name} (${task.id})`).join(", ");
  return waiting.length === 1
    ? `Subagent task ${list} was stopped because its pending request went unanswered when the user sent a new message. If the new message still needs that work, start a new subagent task.`
    : `Subagent tasks ${list} were stopped because their pending requests went unanswered when the user sent a new message. If the new message still needs that work, start new subagent tasks.`;
}
