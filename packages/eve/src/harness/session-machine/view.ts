import type { AuthorizationChallenge } from "#harness/authorization.js";
import type { PendingResponder } from "#harness/hitl/index.js";
import type { TaskToolCall } from "#protocol/task-calls.js";
import type { SessionStateMap, HarnessStepInput } from "#harness/types.js";
import type { ToolContinuation } from "#kernel/continuation.js";
import type { RuntimeWorkflowTaskRequest } from "#shared/runtime-action-types.js";
import {
  initialSessionProjection,
  activeTurnIdOf,
  openRunOf,
  turnCoordinates,
  type SessionProjection,
} from "#protocol/session-projection.js";
import { interactionOwner } from "#protocol/session-projection/selectors.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import {
  readTurnState,
  type Batch,
  type StepCoordinates,
  type TurnState,
  type Work,
} from "./state.js";
import {
  batchApprovalAsks,
  batchContinuations,
  batchPendingTaskToolCalls,
  batchRunningTasks,
} from "./suspended-steps.js";

export { batchApprovalAsks, batchContinuations };

export type {
  ApprovalAsk,
  ApprovedCall,
  Batch,
  StepCoordinates,
  TurnState,
  Work,
  WorkPhase,
} from "./state.js";

import { SESSION_PROJECTION_STATE_KEY } from "#kernel/projection.js";

export { SESSION_PROJECTION_STATE_KEY };

export type TurnView = TurnState & {
  readonly continuations?: readonly ToolContinuation[];
};

export interface SessionView {
  readonly turn: TurnView;
  readonly projection: SessionProjection;
  readonly relayedRequestIds: ReadonlySet<string>;
  readonly responders: Readonly<Record<string, PendingResponder>>;
  readonly responderContext?: Readonly<Record<string, readonly string[]>>;
  readonly signIns: readonly AuthorizationChallenge[];
}

export function storedProjection(state: SessionStateMap | undefined): SessionProjection {
  const stored = state?.[SESSION_PROJECTION_STATE_KEY] as Partial<SessionProjection> | undefined;
  if (stored === undefined) return initialSessionProjection();
  const initial = initialSessionProjection();
  const projection: SessionProjection = {
    counters: stored.counters ?? initial.counters,
    view:
      stored.view === undefined
        ? initial.view
        : stored.view.data === undefined
          ? { ...stored.view, data: [] }
          : stored.view,
    usageWindow: stored.usageWindow,
  };
  return stored.outputStarted === undefined
    ? projection
    : { ...projection, outputStarted: stored.outputStarted };
}

export interface TurnPosition {
  readonly sessionStarted: boolean;
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
  readonly runId?: string;
}

export function turnPosition(projection: SessionProjection): TurnPosition {
  const { sequence, stepIndex } = turnCoordinates(projection);
  const turnId = activeTurnIdOf(projection);
  const position: { -readonly [K in keyof TurnPosition]: TurnPosition[K] } = {
    sessionStarted: projection.view.session.status !== "new",
    sequence,
    stepIndex,
    turnId: turnId ?? "",
  };
  if (turnId === undefined) return position;
  const runId = openRunOf(projection, turnId);
  if (runId !== undefined) position.runId = runId;
  return position;
}

export function activeTurnId(position: Pick<TurnPosition, "sequence" | "turnId">): string {
  return position.turnId === "" ? `turn_${position.sequence}` : position.turnId;
}

export function isBetweenTurns(projection: SessionProjection): boolean {
  return activeTurnIdOf(projection) === undefined;
}

export function detachedContinuations(
  state: SessionStateMap | undefined,
): readonly ToolContinuation[] {
  return readTurnState(state).detached ?? [];
}

export function aliveDetachedIds(
  detached: readonly ToolContinuation[] | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of detached ?? []) {
    if (entry.task?.status !== "idle" && entry.task?.status !== "cancelled") {
      ids.add(entry.callId);
    }
  }
  return ids;
}

export function detachedOwnerOfCall(
  turn: Pick<TurnState, "batches" | "detached">,
): ReadonlyMap<string, ToolContinuation> {
  const roots = new Map<string, ToolContinuation>();
  for (const entry of turn.detached ?? []) {
    if (entry.task?.status !== "idle" && entry.task?.status !== "cancelled") {
      roots.set(entry.callId, entry);
    }
  }
  const owned = new Map<string, ToolContinuation>();
  if (roots.size === 0) return owned;

  const batchesByOwner = new Map<string, Batch[]>();
  for (const batch of turn.batches) {
    if (batch.owner === undefined) continue;
    const list = batchesByOwner.get(batch.owner);
    if (list === undefined) batchesByOwner.set(batch.owner, [batch]);
    else list.push(batch);
  }

  const queuedOwners = new Set<string>();
  const queue: { readonly ownerId: string; readonly root: ToolContinuation }[] = [];
  for (const [ownerId, root] of roots) {
    queuedOwners.add(ownerId);
    queue.push({ ownerId, root });
  }
  for (let i = 0; i < queue.length; i += 1) {
    const { ownerId, root } = queue[i]!;
    for (const batch of batchesByOwner.get(ownerId) ?? []) {
      for (const callId of Object.keys(batch.work)) {
        if (owned.has(callId)) continue;
        owned.set(callId, root);
        if (!queuedOwners.has(callId)) {
          queuedOwners.add(callId);
          queue.push({ ownerId: callId, root });
        }
      }
    }
  }
  return owned;
}

export function detachedOwnerOfBatch(
  turn: Pick<TurnState, "batches" | "detached">,
  batch: Pick<Batch, "owner">,
): ToolContinuation | undefined {
  if (batch.owner === undefined) return undefined;
  const direct = (turn.detached ?? []).find(
    (entry) =>
      entry.callId === batch.owner &&
      entry.task?.status !== "idle" &&
      entry.task?.status !== "cancelled",
  );
  if (direct !== undefined) return direct;
  return detachedOwnerOfCall(turn).get(batch.owner);
}

export function isDetachedOwnedBatch(
  turn: Pick<TurnState, "batches" | "detached">,
  batch: Pick<Batch, "owner">,
): boolean {
  return detachedOwnerOfBatch(turn, batch) !== undefined;
}

function detachedOwnedBatchPredicate(
  turn: Pick<TurnState, "batches" | "detached">,
): (batch: Pick<Batch, "owner">) => boolean {
  const alive = aliveDetachedIds(turn.detached);
  if (alive.size === 0) return () => false;
  const owned = detachedOwnerOfCall(turn);
  return (batch) => batch.owner !== undefined && (alive.has(batch.owner) || owned.has(batch.owner));
}

export function hasForegroundBatches(turn: Pick<TurnState, "batches" | "detached">): boolean {
  const isDetachedOwned = detachedOwnedBatchPredicate(turn);
  return turn.batches.some((batch) => !isDetachedOwned(batch));
}

export function detachedTreeContinuations(
  turn: Pick<TurnState, "batches" | "detached">,
): readonly ToolContinuation[] {
  const isDetachedOwned = detachedOwnedBatchPredicate(turn);
  const ownedBatches = turn.batches.filter(isDetachedOwned);
  return [...(turn.detached ?? []), ...batchContinuations(ownedBatches)];
}

export function foregroundContinuations(
  state: SessionStateMap | undefined,
): readonly ToolContinuation[] {
  return batchContinuations(readTurnState(state).batches);
}

export function queuedInput(state: SessionStateMap | undefined): HarnessStepInput | undefined {
  return readTurnState(state).queued;
}

export function suspendedSteps(
  state: SessionStateMap | undefined,
): readonly (Batch & { readonly tasks: readonly RuntimeWorkflowTaskRequest[] })[] {
  return readTurnState(state).batches.map((batch) => ({
    ...batch,
    tasks: batchRunningTasks(batch),
  }));
}

export interface RuntimeWait {
  readonly event: StepCoordinates;
  readonly callIds: readonly string[];
  readonly tasks: readonly RuntimeWorkflowTaskRequest[];
  readonly taskToolCalls: readonly TaskToolCall[];
}

export function runtimeWait(state: SessionStateMap | undefined): RuntimeWait | undefined {
  const waiting = readTurnState(state).batches.flatMap((batch) => {
    const tasks = batchRunningTasks(batch);
    const taskToolCalls = batchPendingTaskToolCalls(batch);
    return tasks.length === 0 && taskToolCalls.length === 0
      ? []
      : [{ batch, tasks, taskToolCalls }];
  });
  const first = waiting[0];
  if (first === undefined) return undefined;
  const tasks = waiting.flatMap((entry) => entry.tasks);
  const taskToolCalls = waiting.flatMap((entry) => entry.taskToolCalls);
  return {
    callIds: [...tasks.map((task) => task.callId), ...taskToolCalls.map((call) => call.callId)],
    event: first.batch.key,
    taskToolCalls,
    tasks,
  };
}

export function batchForRequest(
  view: SessionView,
  interactionId: string,
): { readonly batch: Batch; readonly callId: string; readonly work: Work } | undefined {
  for (const batch of view.turn.batches) {
    for (const [callId, work] of Object.entries(batch.work)) {
      if (
        work.phase.kind === "awaiting_approval" &&
        work.phase.approval.interactionId === interactionId
      ) {
        return { batch, callId, work };
      }
    }
  }
  return undefined;
}

export function ownOpenRequestIds(view: Omit<SessionView, "turn">): ReadonlySet<string> {
  return new Set(
    openRequests(view.projection.view)
      .filter(
        (row) =>
          (row.origin === undefined ||
            ("callId" in row.subject &&
              view.projection.view.children[row.origin.sessionId] === undefined)) &&
          interactionOwner(view.projection.view, row).taskId === undefined &&
          !view.relayedRequestIds.has(row.interactionId),
      )
      .map((row) => row.interactionId),
  );
}

export function endingStepKeys(view: SessionView): ReadonlySet<string> {
  return new Set(
    view.turn.batches.flatMap((batch) =>
      batch.endsTurn === true ? [stepCoordinatesKey(batch.key)] : [],
    ),
  );
}

export function committedEndingStep(view: SessionView, ending: ReadonlySet<string>): boolean {
  const activeTurnId = activeTurnIdOf(view.projection);
  if (activeTurnId !== undefined && view.turn.endingStepTurnId === activeTurnId) return true;
  if (ending.size === 0) return false;
  const waiting = new Set(view.turn.batches.map((batch) => stepCoordinatesKey(batch.key)));
  return [...ending].some((key) => !waiting.has(key));
}

function stepCoordinatesKey(event: StepCoordinates): string {
  return `${event.turnId}:${event.sequence}:${event.stepIndex}`;
}
