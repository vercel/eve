import { detachedContinuations, storedProjection } from "#harness/session-machine/view.js";
import { openRunOf, turnCoordinates } from "#protocol/session-projection.js";
import {
  activeTurn,
  answeredInteractionIds,
  callTurn,
  interactionOwner,
  openInteractions,
  subjectTurn,
} from "#protocol/session-projection/selectors.js";
import type { SessionView, TurnRow } from "#protocol/session-projection/tables.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import {
  authToPrincipal,
  dedupeSteeredBy,
  foldSteeredBy,
  IDLE_ACTIVE_TURN,
  nonEmptyLabel,
  normalizePrincipal,
  orderWaitKinds,
  waitKindOfInteraction,
  type ActiveTurnSnapshot,
  type ActiveTurnTaskSummary,
  type ActiveTurnWaitKind,
} from "#shared/active-turn.js";
import { hasTurnPayload, isSessionLeaseActive, type SessionRecord } from "./session-record.js";

export type ActiveTurnRecordSlice = Pick<
  SessionRecord,
  | "auth"
  | "hasRunnableWork"
  | "leaseExpiresAt"
  | "linesClosed"
  | "ownerId"
  | "pendingInputs"
  | "state"
  | "wakeAt"
>;

function fallbackCallerFromView(view: SessionView, active: TurnRow): Principal | null {
  if (!("deliveryId" in active.cause)) return null;
  return normalizePrincipal(view.deliveries[active.cause.deliveryId]?.principal);
}

function fallbackSteeredByFromView(
  view: SessionView,
  turnId: string,
  active: TurnRow,
  caller: Principal | null,
): readonly Principal[] | undefined {
  const causeDeliveryId = "deliveryId" in active.cause ? active.cause.deliveryId : undefined;
  const deliveries = Object.values(view.deliveries)
    .filter(
      (entry) =>
        entry.turnId === turnId &&
        entry.deliveryId !== causeDeliveryId &&
        (entry.status === "consumed" || entry.status === "settled"),
    )
    .sort((a, b) => (a.consumedAt ?? a.introducedAt) - (b.consumedAt ?? b.introducedAt));
  return foldSteeredBy(
    deliveries.map((entry) => ({ kind: "message" as const, principal: entry.principal })),
    caller,
  );
}

export function projectActiveTurnFromRecord(
  record: ActiveTurnRecordSlice | undefined,
  now: number = Date.now(),
): ActiveTurnSnapshot {
  if (record === undefined || record.linesClosed === true) {
    return IDLE_ACTIVE_TURN;
  }

  const projection = storedProjection(record.state);
  const view = projection.view;
  if (view.session.status === "ended") {
    return IDLE_ACTIVE_TURN;
  }

  const active = activeTurn(view);
  if (active === undefined) {
    if (isSessionLeaseActive(record as SessionRecord, now)) {
      const starting = record.pendingInputs.find(hasTurnPayload);
      if (starting !== undefined) {
        return {
          caller: authToPrincipal(starting.auth),
          status: "running",
          turnId: turnCoordinates(projection).turnId,
        };
      }
    }
    return IDLE_ACTIVE_TURN;
  }

  const turnId = active.turnId;
  const caller =
    record.auth !== undefined
      ? authToPrincipal(record.auth.current)
      : fallbackCallerFromView(view, active);
  const steeredBy =
    record.auth !== undefined
      ? dedupeSteeredBy(
          (record.auth.steeredBy ?? []).map((entry) => authToPrincipal(entry)),
          caller,
        )
      : fallbackSteeredByFromView(view, turnId, active, caller);

  const workingTasks: ActiveTurnTaskSummary[] = [];
  const detachedTaskIds = new Set<string>();
  for (const continuation of detachedContinuations(record.state)) {
    if (continuation.detached !== true || continuation.task === undefined) continue;
    detachedTaskIds.add(continuation.task.taskId);
    const starterId = view.tasks[continuation.task.taskId]?.startedBy.callId;
    const call =
      view.calls[continuation.callId] ??
      (starterId !== undefined ? view.calls[starterId] : undefined);
    const ownerTurn = call !== undefined ? callTurn(view, call) : undefined;
    if (continuation.task.holdsTurn !== true || (ownerTurn !== undefined && ownerTurn !== turnId)) {
      continue;
    }
    if (continuation.task.status === "idle" || continuation.task.status === "cancelled") {
      continue;
    }
    const label = nonEmptyLabel(call?.label ?? call?.capability.label);
    workingTasks.push({
      id: continuation.task.taskId,
      ...(label !== undefined && { label }),
      tool: continuation.task.toolName,
    });
  }

  for (const task of Object.values(view.tasks)) {
    if (task.status !== "running" || detachedTaskIds.has(task.taskId)) continue;
    const starter = view.calls[task.startedBy.callId];
    const ownerTurn = starter !== undefined ? callTurn(view, starter) : undefined;
    if (ownerTurn !== undefined ? ownerTurn !== turnId : task.introducedAt < active.introducedAt) {
      continue;
    }
    const label = nonEmptyLabel(starter?.label ?? starter?.capability.label);
    workingTasks.push({
      id: task.taskId,
      ...(label !== undefined && { label }),
      tool: task.name,
    });
  }

  const waitKinds = new Set<ActiveTurnWaitKind>();
  const answered = answeredInteractionIds(view);
  for (const row of openInteractions(view)) {
    if (answered.has(row.interactionId)) continue;
    const ownerTurn = interactionOwner(view, row).turnId ?? subjectTurn(view, row);
    if (ownerTurn !== undefined && ownerTurn !== turnId) continue;
    const kind = waitKindOfInteraction(row.request.kind);
    if (kind !== undefined) waitKinds.add(kind);
  }

  const hasPersonWait = waitKinds.size > 0;
  if (workingTasks.length > 0) {
    waitKinds.add("tasks");
  }

  const waitingOn = orderWaitKinds(waitKinds);
  const hasOpenModelRun = openRunOf(projection, turnId) !== undefined;
  const status: ActiveTurnSnapshot["status"] =
    !hasOpenModelRun &&
    record.hasRunnableWork !== true &&
    (hasPersonWait || workingTasks.length > 0)
      ? "paused"
      : "running";

  return {
    caller,
    status,
    ...(steeredBy !== undefined && { steeredBy }),
    turnId,
    ...(waitingOn !== undefined && { waitingOn }),
    ...(workingTasks.length > 0 && { workingTasks }),
  };
}
