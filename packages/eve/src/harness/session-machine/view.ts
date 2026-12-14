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

const VIEW_DICTIONARY_TABLES = [
  "deliveries",
  "turns",
  "runs",
  "calls",
  "tasks",
  "interactions",
  "responses",
  "changes",
  "parts",
  "children",
] as const;

let lastCompactProjectionRaw: string | undefined;
let lastCompactProjectionValue: SessionProjection | undefined;

function toNullProtoDictionary(value: unknown): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (typeof value === "object" && value !== null) {
    Object.assign(out, value);
  }
  return out;
}

export function unpackCompactProjection(raw: string): SessionProjection {
  if (raw === lastCompactProjectionRaw && lastCompactProjectionValue !== undefined) {
    return lastCompactProjectionValue;
  }
  const parsed = JSON.parse(raw) as Partial<SessionProjection>;
  const view = parsed.view as Record<string, unknown> | undefined;
  if (view !== undefined) {
    for (const table of VIEW_DICTIONARY_TABLES) {
      if (table in view) view[table] = toNullProtoDictionary(view[table]);
    }
    const usage = view.usage as { byKind?: unknown } | undefined;
    if (usage !== undefined && "byKind" in usage) {
      usage.byKind = toNullProtoDictionary(usage.byKind);
    }
  }
  const projection = normalizeStoredProjection(parsed);
  lastCompactProjectionRaw = raw;
  lastCompactProjectionValue = projection;
  return projection;
}

function normalizeStoredProjection(stored: Partial<SessionProjection>): SessionProjection {
  if (
    stored.counters !== undefined &&
    stored.view !== undefined &&
    stored.view.data !== undefined
  ) {
    return stored as SessionProjection;
  }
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

export function storedProjection(state: SessionStateMap | undefined): SessionProjection {
  const raw = state?.[SESSION_PROJECTION_STATE_KEY];
  if (raw === undefined) return initialSessionProjection();
  if (typeof raw === "string") return unpackCompactProjection(raw);
  return normalizeStoredProjection(raw as Partial<SessionProjection>);
}

export interface TurnPosition {
  readonly sessionStarted: boolean;
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
  readonly assistantOutputStarted?: boolean;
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
  if (projection.outputStarted === turnId) position.assistantOutputStarted = true;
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
  if (ending.size === 0) return false;
  const waiting = new Set(view.turn.batches.map((batch) => stepCoordinatesKey(batch.key)));
  return [...ending].some((key) => !waiting.has(key));
}

function stepCoordinatesKey(event: StepCoordinates): string {
  return `${event.turnId}:${event.sequence}:${event.stepIndex}`;
}
