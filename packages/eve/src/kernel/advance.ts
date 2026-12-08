import {
  earliestWakeAt,
  hasRunnableContinuation,
  nextContinuationForStep,
} from "#kernel/continuation.js";
import type {
  AdvanceResult,
  KernelEffect,
  KernelEvent,
  KernelMode,
  KernelPhase,
  KernelSnapshot,
  KernelState,
  TerminalEffect,
} from "#kernel/types.js";

export const EMPTY_SNAPSHOT: KernelSnapshot = {
  activeTurnId: undefined,
  awaitsProviderToolResult: false,
  blocked: false,
  continuations: [],
  endingStepCommitted: false,
  hasQueuedClientContext: false,
  hasQueuedTurnInput: false,
  queuedMessagePresent: false,
  workingTaskIds: [],
};

const TERMINAL_KINDS: ReadonlySet<KernelEffect["kind"]> = new Set([
  "clear_context",
  "compact_history",
  "direct_reply",
  "resume_continuation",
  "call_model",
  "settle_turn",
  "park",
  "yield_queued",
  "hold",
  "done",
]);

export function initialKernelState(
  mode: KernelMode,
  snapshot: KernelSnapshot = EMPTY_SNAPSHOT,
): KernelState {
  return {
    approvedCount: 0,
    consumedMessage: false,
    hasDeliveries: false,
    hasTurnMessages: false,
    mode,
    opensTurn: false,
    phase: "enter",
    runtimeEndsTurn: false,
    runtimeWaited: false,
    settledApprovals: false,
    snapshot,
  };
}

export function isTerminalEffect(effect: KernelEffect): effect is TerminalEffect {
  return TERMINAL_KINDS.has(effect.kind);
}

function finish(state: KernelState, effect: TerminalEffect = { kind: "done" }): AdvanceResult {
  return { effect, state: { ...state, phase: "done" } };
}

function stepTo(state: KernelState, phase: KernelPhase, effect: KernelEffect): AdvanceResult {
  return { effect, state: { ...state, phase } };
}

function expectEvent<T extends KernelEvent["type"]>(
  state: KernelState,
  event: KernelEvent,
  expected: T,
): Extract<KernelEvent, { readonly type: T }> {
  if (event.type !== expected) {
    throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
  }
  return event as Extract<KernelEvent, { readonly type: T }>;
}

function parkEffect(
  snapshot: KernelSnapshot,
  options: { readonly queueCompactInput: boolean; readonly queueTurnInputFirst?: boolean },
): TerminalEffect {
  const wakeAt = earliestWakeAt(snapshot.continuations);
  return {
    kind: "park",
    queueCompactInput: options.queueCompactInput,
    ...(options.queueTurnInputFirst !== undefined && {
      queueTurnInputFirst: options.queueTurnInputFirst,
    }),
    ...(wakeAt !== undefined && { wakeAt }),
  };
}

function proceedAfterDecisions(state: KernelState): AdvanceResult {
  const { snapshot } = state;
  const steered = state.hasTurnMessages || snapshot.queuedMessagePresent;
  const continuationStep = nextContinuationForStep(snapshot.continuations, { steered });
  if (continuationStep !== undefined) {
    const { continuation } = continuationStep;
    return continuationStep.action === "cancel"
      ? stepTo(state, "awaiting_continuation_cancel", {
          callId: continuation.callId,
          continuationKind: continuation.kind,
          kind: "cancel_continuation",
        })
      : finish(state, {
          callId: continuation.callId,
          continuationKind: continuation.kind,
          kind: "resume_continuation",
        });
  }
  if (snapshot.blocked) return finish(state, parkEffect(snapshot, { queueCompactInput: false }));
  if (snapshot.hasQueuedTurnInput && !snapshot.awaitsProviderToolResult) {
    return finish(state, { kind: "yield_queued" });
  }
  const endsTurn = state.runtimeEndsTurn || snapshot.endingStepCommitted;
  if (endsTurn && !state.hasTurnMessages && !snapshot.hasQueuedTurnInput) {
    return snapshot.workingTaskIds.length > 0
      ? finish(state, { kind: "hold", taskIds: snapshot.workingTaskIds })
      : finish(state, { kind: "settle_turn" });
  }
  return finish(state, {
    kind: "call_model",
    takeQueuedClientContext:
      snapshot.hasQueuedClientContext &&
      !(snapshot.awaitsProviderToolResult && snapshot.hasQueuedTurnInput),
  });
}

export function advance(
  state: KernelState,
  event: KernelEvent,
  snapshot: KernelSnapshot = state.snapshot,
): AdvanceResult {
  const current: KernelState = snapshot === state.snapshot ? state : { ...state, snapshot };
  switch (current.phase) {
    case "enter": {
      expectEvent(current, event, "step_entered");
      if (current.mode === "clear_only") return finish(current, { kind: "clear_context" });
      if (current.mode === "compact_only") return finish(current, { kind: "compact_history" });
      if (current.mode === "direct_reply") return finish(current, { kind: "direct_reply" });
      return stepTo(current, "awaiting_runtime", { kind: "settle_runtime_work" });
    }
    case "awaiting_runtime": {
      const settled = expectEvent(current, event, "runtime_settled");
      const next = { ...current, runtimeEndsTurn: settled.endsTurn, runtimeWaited: settled.waited };
      return settled.ended
        ? finish(next)
        : stepTo(next, "awaiting_intake", {
            kind: "admit_human_input",
            takeQueued: !settled.waited,
          });
    }
    case "awaiting_intake": {
      const admitted = expectEvent(current, event, "human_input_admitted");
      const next = {
        ...current,
        consumedMessage: admitted.consumedMessage,
        opensTurn: admitted.opensTurn,
      };
      return admitted.stopped
        ? finish(next)
        : stepTo(next, "awaiting_settle", { kind: "settle_human_input" });
    }
    case "awaiting_settle": {
      const settled = expectEvent(current, event, "human_input_settled");
      const next = {
        ...current,
        approvedCount: settled.approvedCount,
        settledApprovals: settled.settledApprovals,
      };
      const queueTurnInputFirst =
        settled.approvedCount > 0 ||
        settled.settledApprovals ||
        (snapshot.awaitsProviderToolResult && snapshot.activeTurnId !== undefined);
      if (
        settled.approvedCount === 0 &&
        !hasRunnableContinuation(snapshot.continuations) &&
        snapshot.blocked
      ) {
        return finish(next, parkEffect(snapshot, { queueCompactInput: true, queueTurnInputFirst }));
      }
      return stepTo(next, "awaiting_turn_input", {
        kind: "prepare_turn_input",
        queueTurnInputFirst,
      });
    }
    case "awaiting_turn_input": {
      const prepared = expectEvent(current, event, "turn_input_prepared");
      const next = {
        ...current,
        hasDeliveries: prepared.hasDeliveries,
        hasTurnMessages: prepared.hasTurnMessages,
      };
      if (current.opensTurn) return stepTo(next, "awaiting_open_turn", { kind: "open_turn" });
      if (prepared.hasDeliveries) {
        return stepTo(next, "awaiting_open_turn", { kind: "join_deliveries" });
      }
      if (snapshot.activeTurnId === undefined) return finish(next);
      return stepTo(next, "awaiting_hook_check", { kind: "check_hook_failure" });
    }
    case "awaiting_open_turn": {
      const opened = expectEvent(current, event, "turn_opened");
      if (opened.failed || (!current.opensTurn && snapshot.activeTurnId === undefined)) {
        return finish(current);
      }
      return stepTo(current, "awaiting_hook_check", { kind: "check_hook_failure" });
    }
    case "awaiting_hook_check": {
      const checked = expectEvent(current, event, "hook_checked");
      return checked.failed
        ? finish(current)
        : stepTo(current, "awaiting_decisions", { kind: "apply_human_decisions" });
    }
    case "awaiting_decisions": {
      const applied = expectEvent(current, event, "human_decisions_applied");
      return applied.stopped ? finish(current) : proceedAfterDecisions(current);
    }
    case "awaiting_continuation_cancel": {
      expectEvent(current, event, "continuation_cancelled");
      return proceedAfterDecisions(current);
    }
    case "done": {
      throw new Error(`Cannot advance a completed kernel state with event "${event.type}".`);
    }
  }
}
