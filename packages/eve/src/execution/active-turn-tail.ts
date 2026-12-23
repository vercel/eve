import type { Principal, StoredLine } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { isFactType } from "#protocol/session-events/catalog.js";
import {
  foldSteeredBy,
  IDLE_ACTIVE_TURN,
  nonEmptyLabel,
  normalizePrincipal,
  orderWaitKinds,
  waitKindOfInteraction,
  type ActiveTurnSnapshot,
  type ActiveTurnTaskSummary,
  type ActiveTurnWaitKind,
  type SteeredByEntry,
} from "#shared/active-turn.js";

export const ACTIVE_TURN_INITIAL_TAIL_LINES = 64;
export const ACTIVE_TURN_EXPANDED_TAIL_LINES = 512;

export interface ActiveTurnTailFoldResult {
  readonly snapshot: ActiveTurnSnapshot;
  readonly needsStepBack: boolean;
}

interface TrackedCall {
  readonly isControl?: true;
  readonly label?: string;
  readonly status: "requested" | "running" | "settled";
  readonly taskId?: string;
}

function factTurnId(fact: Fact): string | undefined {
  if (fact.scope?.turnId !== undefined) return fact.scope.turnId;
  switch (fact.type) {
    case "turn.started":
    case "turn.paused":
    case "turn.settled":
    case "delivery.consumed":
      return fact.data.turnId;
    case "model.requested":
      return "turnId" in fact.data.owner ? fact.data.owner.turnId : undefined;
    case "call.requested":
      return "turnId" in fact.data.owner ? fact.data.owner.turnId : undefined;
    case "interaction.opened":
      return "turnId" in fact.data.subject ? fact.data.subject.turnId : undefined;
    default:
      return undefined;
  }
}

type TrackedSteerEvent =
  | {
      readonly canClear: boolean;
      readonly deliveryId: string;
      readonly hasParts: boolean;
      readonly kind: "delivery";
    }
  | { readonly deliveryId: string; readonly kind: "question-answer" };

export function foldActiveTurnTail(
  lines: readonly StoredLine[],
  options: { readonly startIndex: number },
): ActiveTurnTailFoldResult {
  const { startIndex } = options;
  let sessionEnded = false;
  let sawTurnBoundary = false;

  const admittedPrincipals = new Map<string, Principal | null>();
  const responseMeta = new Map<
    string,
    { readonly deliveryId: string; readonly interactionId: string }
  >();
  const settledTurns = new Set<string>();

  let currentTurnId: string | undefined;
  let reachedTurnStart = false;
  let turnCauseDeliveryId: string | undefined;
  let steerEvents: TrackedSteerEvent[] = [];

  const openInteractions = new Map<string, ActiveTurnWaitKind | undefined>();
  const questionInteractions = new Set<string>();
  const pausedAwaiting = new Set<string>();
  const answeredInteractions = new Set<string>();
  const calls = new Map<string, TrackedCall>();
  const openTasks = new Map<string, ActiveTurnTaskSummary>();
  const endedTasks = new Set<string>();
  const openRuns = new Set<string>();

  const resetTurnState = () => {
    currentTurnId = undefined;
    reachedTurnStart = false;
    turnCauseDeliveryId = undefined;
    steerEvents = [];
    openInteractions.clear();
    questionInteractions.clear();
    pausedAwaiting.clear();
    answeredInteractions.clear();
    calls.clear();
    openTasks.clear();
    endedTasks.clear();
    openRuns.clear();
  };

  const observeTurn = (turnId: string | undefined) => {
    if (turnId === undefined || settledTurns.has(turnId)) return;
    if (currentTurnId === undefined) {
      currentTurnId = turnId;
    }
  };

  const belongsToCurrentTurn = (turnId: string | undefined): boolean => {
    if (turnId !== undefined && settledTurns.has(turnId)) return false;
    observeTurn(turnId);
    return turnId === undefined || currentTurnId === turnId;
  };

  const hasOpenApproval = (): boolean => {
    for (const [interactionId, kind] of openInteractions) {
      if (kind === "approval" && !answeredInteractions.has(interactionId)) {
        return true;
      }
    }
    return false;
  };

  for (const line of lines) {
    if ("progress" in line && line.progress !== null && typeof line.progress === "object") {
      if (sessionEnded) break;
      const scope = (
        line.progress as {
          readonly scope?: { readonly runId?: unknown; readonly turnId?: unknown };
        }
      ).scope;
      const progressTurnId = scope?.turnId;
      if (typeof progressTurnId === "string" && !settledTurns.has(progressTurnId)) {
        observeTurn(progressTurnId);
        const progressRunId = scope?.runId;
        if (typeof progressRunId === "string" && currentTurnId === progressTurnId) {
          openRuns.add(progressRunId);
        }
      }
      continue;
    }
    if (!("facts" in line) || !Array.isArray(line.facts)) continue;
    for (const raw of line.facts) {
      if (raw === null || typeof raw !== "object") continue;
      const fact = raw as Fact;
      if (!isFactType(fact.type) || fact.data === null || typeof fact.data !== "object") continue;
      if (sessionEnded) break;

      switch (fact.type) {
        case "session.ended": {
          sessionEnded = true;
          sawTurnBoundary = true;
          resetTurnState();
          break;
        }
        case "delivery.admitted": {
          admittedPrincipals.set(fact.data.deliveryId, normalizePrincipal(fact.data.principal));
          break;
        }
        case "response.submitted": {
          responseMeta.set(fact.data.responseId, {
            deliveryId: fact.data.deliveryId,
            interactionId: fact.data.interactionId,
          });
          break;
        }
        case "response.admitted": {
          const meta = responseMeta.get(fact.data.responseId);
          if (meta !== undefined) {
            answeredInteractions.add(meta.interactionId);
            pausedAwaiting.delete(meta.interactionId);
            if (questionInteractions.has(meta.interactionId)) {
              steerEvents.push({ deliveryId: meta.deliveryId, kind: "question-answer" });
            }
          }
          break;
        }
        case "turn.started": {
          sawTurnBoundary = true;
          resetTurnState();
          currentTurnId = fact.data.turnId;
          reachedTurnStart = true;
          turnCauseDeliveryId =
            "deliveryId" in fact.data.cause ? fact.data.cause.deliveryId : undefined;
          break;
        }
        case "turn.settled": {
          sawTurnBoundary = true;
          settledTurns.add(fact.data.turnId);
          if (currentTurnId === undefined || currentTurnId === fact.data.turnId) {
            resetTurnState();
          }
          break;
        }
        case "turn.paused": {
          observeTurn(fact.data.turnId);
          if (currentTurnId === fact.data.turnId) {
            for (const entry of fact.data.awaiting) {
              if (!answeredInteractions.has(entry.interactionId)) {
                pausedAwaiting.add(entry.interactionId);
              }
            }
          }
          break;
        }
        case "delivery.consumed": {
          observeTurn(fact.data.turnId);
          if (currentTurnId === fact.data.turnId) {
            const hasParts = fact.data.parts.length > 0;
            steerEvents.push({
              canClear: hasParts && !hasOpenApproval(),
              deliveryId: fact.data.deliveryId,
              hasParts,
              kind: "delivery",
            });
          }
          break;
        }
        case "interaction.opened": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          const kind = waitKindOfInteraction(fact.data.request.kind);
          openInteractions.set(fact.data.interactionId, kind);
          if (fact.data.request.kind === "question") {
            questionInteractions.add(fact.data.interactionId);
          }
          break;
        }
        case "interaction.settled": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          openInteractions.delete(fact.data.interactionId);
          pausedAwaiting.delete(fact.data.interactionId);
          answeredInteractions.delete(fact.data.interactionId);
          break;
        }
        case "call.requested": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          const label = nonEmptyLabel(fact.data.capability.label);
          calls.set(fact.data.callId, {
            ...(fact.data.capability.kind === "control" && { isControl: true as const }),
            ...(label !== undefined && { label }),
            status: "requested",
          });
          break;
        }
        case "call.started": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          const prev = calls.get(fact.data.callId);
          calls.set(fact.data.callId, {
            ...(prev?.isControl === true && { isControl: true as const }),
            ...(prev?.label !== undefined && { label: prev.label }),
            status: "running",
            ...(fact.data.taskId !== undefined && { taskId: fact.data.taskId }),
          });
          break;
        }
        case "call.settled": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          const prev = calls.get(fact.data.callId);
          const label = nonEmptyLabel(fact.data.label) ?? prev?.label;
          calls.set(fact.data.callId, {
            ...(prev?.isControl === true && { isControl: true as const }),
            ...(label !== undefined && { label }),
            status: "settled",
            ...(prev?.taskId !== undefined && { taskId: prev.taskId }),
          });
          if (prev?.taskId !== undefined && label !== undefined) {
            const existingTask = openTasks.get(prev.taskId);
            if (existingTask !== undefined && existingTask.label === undefined) {
              openTasks.set(prev.taskId, { ...existingTask, label });
            }
          }
          break;
        }
        case "task.started": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          const starter = calls.get(fact.data.startedBy.callId);
          if (starter !== undefined && starter.taskId === undefined) {
            calls.set(fact.data.startedBy.callId, { ...starter, taskId: fact.data.taskId });
          }
          if (!endedTasks.has(fact.data.taskId)) {
            const label = nonEmptyLabel(starter?.label);
            openTasks.set(fact.data.taskId, {
              id: fact.data.taskId,
              ...(label !== undefined && { label }),
              tool: fact.data.name,
            });
          }
          break;
        }
        case "task.ended": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          endedTasks.add(fact.data.taskId);
          openTasks.delete(fact.data.taskId);
          break;
        }
        case "model.requested":
        case "model.started": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          openRuns.add(fact.data.runId);
          break;
        }
        case "model.settled": {
          if (!belongsToCurrentTurn(factTurnId(fact))) break;
          openRuns.delete(fact.data.runId);
          break;
        }
        default: {
          observeTurn(factTurnId(fact));
          break;
        }
      }
    }
    if (sessionEnded) break;
  }

  if (sessionEnded) {
    return { needsStepBack: false, snapshot: IDLE_ACTIVE_TURN };
  }

  if (currentTurnId === undefined) {
    return {
      needsStepBack: !sawTurnBoundary && startIndex > 0,
      snapshot: IDLE_ACTIVE_TURN,
    };
  }

  const missingCauseDelivery =
    reachedTurnStart &&
    turnCauseDeliveryId !== undefined &&
    !admittedPrincipals.has(turnCauseDeliveryId) &&
    startIndex > 0;

  let missingAwaitingInteraction = false;
  for (const interactionId of pausedAwaiting) {
    if (!openInteractions.has(interactionId) && !answeredInteractions.has(interactionId)) {
      missingAwaitingInteraction = true;
      break;
    }
  }

  let missingSteererDelivery = false;
  const steeredByEntries: SteeredByEntry[] = [];
  for (const entry of steerEvents) {
    if (entry.kind === "delivery") {
      if (entry.deliveryId === turnCauseDeliveryId || !entry.hasParts) {
        continue;
      }
      if (!admittedPrincipals.has(entry.deliveryId) && startIndex > 0) {
        missingSteererDelivery = true;
      }
      steeredByEntries.push({
        canClear: entry.canClear,
        kind: "message",
        principal: admittedPrincipals.get(entry.deliveryId),
      });
    } else {
      if (!admittedPrincipals.has(entry.deliveryId) && startIndex > 0) {
        missingSteererDelivery = true;
      }
      steeredByEntries.push({
        kind: "question-answer",
        principal: admittedPrincipals.get(entry.deliveryId),
      });
    }
  }

  const truncated = !reachedTurnStart || missingCauseDelivery || missingSteererDelivery;
  const needsStepBack = (truncated || missingAwaitingInteraction) && startIndex > 0;

  const caller: Principal | null | undefined = truncated
    ? undefined
    : turnCauseDeliveryId !== undefined
      ? (admittedPrincipals.get(turnCauseDeliveryId) ?? null)
      : null;

  const steeredBy = caller === undefined ? undefined : foldSteeredBy(steeredByEntries, caller);

  const waitKinds = new Set<ActiveTurnWaitKind>();
  let hasOpenPersonWait = false;
  for (const [interactionId, kind] of openInteractions) {
    if (answeredInteractions.has(interactionId)) continue;
    hasOpenPersonWait = true;
    if (kind !== undefined) waitKinds.add(kind);
  }
  if (missingAwaitingInteraction) {
    hasOpenPersonWait = true;
  }

  const workingTasks = [...openTasks.values()];
  if (workingTasks.length > 0) {
    waitKinds.add("tasks");
  }

  let hasOpenForegroundCall = false;
  for (const call of calls.values()) {
    if (call.status !== "settled" && call.taskId === undefined && call.isControl !== true) {
      hasOpenForegroundCall = true;
      break;
    }
  }

  const waitingOn = orderWaitKinds(waitKinds);
  const status: ActiveTurnSnapshot["status"] =
    hasOpenPersonWait || (workingTasks.length > 0 && openRuns.size === 0 && !hasOpenForegroundCall)
      ? "paused"
      : "running";

  return {
    needsStepBack,
    snapshot: {
      ...(caller !== undefined && { caller }),
      status,
      ...(steeredBy !== undefined && { steeredBy }),
      ...(truncated && { truncated: true as const }),
      turnId: currentTurnId,
      ...(waitingOn !== undefined && { waitingOn }),
      ...(workingTasks.length > 0 && { workingTasks }),
    },
  };
}

export async function readActiveTurnFromStream(input: {
  readonly getTailInfo: () => Promise<{ readonly closed?: boolean; readonly tailIndex: number }>;
  readonly readLines: (startIndex: number, tailIndex: number) => Promise<readonly StoredLine[]>;
}): Promise<ActiveTurnSnapshot> {
  const tail = await input.getTailInfo();
  if (tail.closed === true || tail.tailIndex < 0) {
    return IDLE_ACTIVE_TURN;
  }

  const firstStart = Math.max(0, tail.tailIndex - ACTIVE_TURN_INITIAL_TAIL_LINES);
  const firstLines = await input.readLines(firstStart, tail.tailIndex);
  const first = foldActiveTurnTail(firstLines, { startIndex: firstStart });
  if (!first.needsStepBack || firstStart === 0) {
    return first.snapshot;
  }

  const expandedStart = Math.max(0, tail.tailIndex - ACTIVE_TURN_EXPANDED_TAIL_LINES);
  const expandedLines = await input.readLines(expandedStart, tail.tailIndex);
  return foldActiveTurnTail(expandedLines, { startIndex: expandedStart }).snapshot;
}
