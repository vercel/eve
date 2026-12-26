import { isSessionLimitContinuationRequestId } from "#kernel/admission.js";
import type {
  ChildRow,
  InteractionRow,
  SessionView as SessionTables,
} from "#protocol/session-projection/tables.js";

export interface RelayTarget {
  readonly callId: string;
  readonly childSessionId: string;
}

function taskIdForCall(tables: SessionTables, callId: string): string | undefined {
  const row = tables.calls[callId];
  if (row?.taskId !== undefined) return row.taskId;
  return Object.values(tables.tasks).find((task) => task.startedBy.callId === callId)?.taskId;
}

function childOwnsCall(tables: SessionTables, child: ChildRow, callId: string): boolean {
  if ("callId" in child.owner && child.owner.callId === callId) return true;
  if (child.deliveries?.some((delivery) => delivery.callId === callId) === true) return true;
  const taskId = taskIdForCall(tables, callId);
  if ("taskId" in child.owner) {
    if (taskId === child.owner.taskId) return true;
    if (tables.tasks[child.owner.taskId]?.startedBy.callId === callId) return true;
  }
  if (taskId === undefined) return false;
  if ("callId" in child.owner && taskIdForCall(tables, child.owner.callId) === taskId) return true;
  return (
    child.deliveries?.some((delivery) => taskIdForCall(tables, delivery.callId) === taskId) === true
  );
}

export function resolveRelaySubjectCallId(
  tables: SessionTables,
  target: RelayTarget,
): string | undefined {
  const { callId, childSessionId } = target;
  const served = tables.calls[callId];
  const isRunningTask = (taskId: string | undefined): boolean =>
    taskId !== undefined && tables.tasks[taskId]?.status === "running";

  if (served !== undefined && served.status !== "settled") {
    return callId;
  }

  const child = tables.children[childSessionId];
  if (child?.deliveries !== undefined && childOwnsCall(tables, child, callId)) {
    const childTaskId =
      "taskId" in child.owner ? child.owner.taskId : taskIdForCall(tables, child.owner.callId);
    for (let i = child.deliveries.length - 1; i >= 0; i -= 1) {
      const candidate = child.deliveries[i]!.callId;
      const row = tables.calls[candidate];
      if (
        row !== undefined &&
        (row.status !== "settled" ||
          isRunningTask(row.taskId ?? taskIdForCall(tables, candidate) ?? childTaskId))
      ) {
        if (row.taskId === undefined && childTaskId !== undefined) {
          return tables.tasks[childTaskId]?.startedBy.callId ?? candidate;
        }
        return candidate;
      }
    }
  }

  const taskId = taskIdForCall(tables, callId);
  if (taskId !== undefined && isRunningTask(taskId)) {
    let newestCallId: string | undefined;
    let newestAt = served?.introducedAt ?? -1;
    for (const row of Object.values(tables.calls)) {
      if (row.taskId === taskId && row.introducedAt > newestAt) {
        newestAt = row.introducedAt;
        newestCallId = row.callId;
      }
    }
    if (newestCallId !== undefined) return newestCallId;
    return callId;
  }

  return undefined;
}

export function matchesRelayedMirror(
  tables: SessionTables,
  mirror: InteractionRow,
  target: RelayTarget,
): boolean {
  if (mirror.origin === undefined || !("callId" in mirror.subject)) return false;
  const subjectCallId = mirror.subject.callId;
  if (subjectCallId === target.callId) return true;
  if (mirror.origin.sessionId !== target.childSessionId) return false;

  const child = tables.children[target.childSessionId];
  if (
    child !== undefined &&
    childOwnsCall(tables, child, target.callId) &&
    childOwnsCall(tables, child, subjectCallId)
  ) {
    return true;
  }

  const targetTask = taskIdForCall(tables, target.callId);
  const subjectTask = taskIdForCall(tables, subjectCallId);
  return targetTask !== undefined && targetTask === subjectTask;
}

export function isStaleRelayedOrBudgetAnswer(
  tables: SessionTables,
  interactionId: string,
): boolean {
  if (tables.session.status === "new") return false;
  const row = tables.interactions[interactionId];
  if (row !== undefined) {
    return row.status === "settled" && row.request.kind === "budget";
  }
  return isSessionLimitContinuationRequestId(interactionId);
}

export function staleRelayedAnswerReason(
  interactionIds: readonly string[],
  tables: SessionTables,
): string {
  if (interactionIds.length === 1) {
    const id = interactionIds[0]!;
    return tables.interactions[id]?.status === "settled"
      ? `Interaction "${id}" is already settled.`
      : `Interaction "${id}" is no longer open.`;
  }
  return "The answered interactions are no longer open.";
}

export function hasDeliverableParentContent(
  payload:
    | {
        readonly answers?: readonly unknown[];
        readonly history?: readonly unknown[];
        readonly message?: unknown;
      }
    | undefined,
): boolean {
  if (payload === undefined) return false;
  return (
    payload.message !== undefined ||
    (payload.answers?.length ?? 0) > 0 ||
    (payload.history?.length ?? 0) > 0
  );
}
