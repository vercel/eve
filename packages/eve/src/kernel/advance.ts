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

export function advance(state: KernelState, event: KernelEvent): AdvanceResult {
  switch (state.phase) {
    case "enter": {
      expectEvent(state, event, "step_entered");
      if (state.mode === "clear_only") return finish(state, { kind: "clear_context" });
      if (state.mode === "compact_only") return finish(state, { kind: "compact_history" });
      return stepTo(state, "awaiting_runtime", { kind: "settle_runtime_work" });
    }

    case "awaiting_runtime": {
      const settled = expectEvent(state, event, "runtime_settled");
      const next: KernelState = {
        ...state,
        runtimeEndsTurn: settled.endsTurn,
        runtimeWaited: settled.waited,
        snapshot: settled.snapshot,
      };
      return settled.ended
        ? finish(next)
        : stepTo(next, "awaiting_intake", {
            kind: "admit_human_input",
            takeQueued: !settled.waited,
          });
    }

    case "awaiting_intake": {
      const admitted = expectEvent(state, event, "human_input_admitted");
      const next: KernelState = {
        ...state,
        consumedMessage: admitted.consumedMessage,
        opensTurn: admitted.opensTurn,
        snapshot: admitted.snapshot,
      };
      return admitted.stopped
        ? finish(next)
        : stepTo(next, "awaiting_settle", { kind: "settle_human_input" });
    }

    case "awaiting_settle": {
      const settled = expectEvent(state, event, "human_input_settled");
      const { snapshot } = settled;
      const next: KernelState = {
        ...state,
        approvedCount: settled.approvedCount,
        settledApprovals: settled.settledApprovals,
        snapshot,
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
      const prepared = expectEvent(state, event, "turn_input_prepared");
      const next: KernelState = {
        ...state,
        hasDeliveries: prepared.hasDeliveries,
        hasTurnMessages: prepared.hasTurnMessages,
        snapshot: prepared.snapshot,
      };
      if (state.opensTurn) return stepTo(next, "awaiting_open_turn", { kind: "open_turn" });
      if (prepared.hasDeliveries) {
        return stepTo(next, "awaiting_open_turn", { kind: "join_deliveries" });
      }
      if (prepared.snapshot.activeTurnId === undefined) return finish(next);
      return stepTo(next, "awaiting_hook_check", { kind: "check_hook_failure" });
    }

    case "awaiting_open_turn": {
      const opened = expectEvent(state, event, "turn_opened");
      const next: KernelState = { ...state, snapshot: opened.snapshot };
      if (opened.failed || (!state.opensTurn && opened.snapshot.activeTurnId === undefined)) {
        return finish(next);
      }
      return stepTo(next, "awaiting_hook_check", { kind: "check_hook_failure" });
    }

    case "awaiting_hook_check": {
      const checked = expectEvent(state, event, "hook_checked");
      const next: KernelState = { ...state, snapshot: checked.snapshot };
      return checked.failed
        ? finish(next)
        : stepTo(next, "awaiting_decisions", { kind: "apply_human_decisions" });
    }

    case "awaiting_decisions": {
      const applied = expectEvent(state, event, "human_decisions_applied");
      const next: KernelState = { ...state, snapshot: applied.snapshot };
      return applied.stopped ? finish(next) : proceedAfterDecisions(next);
    }

    case "awaiting_continuation_cancel": {
      const cancelled = expectEvent(state, event, "continuation_cancelled");
      return proceedAfterDecisions({ ...state, snapshot: cancelled.snapshot });
    }

    case "done": {
      throw new Error(`Cannot advance a completed kernel state with event "${event.type}".`);
    }
  }
}
