import type {
  AdvanceResult,
  KernelEffect,
  KernelEvent,
  KernelMode,
  KernelSnapshot,
  KernelState,
} from "#kernel/types.js";

export const EMPTY_SNAPSHOT: KernelSnapshot = {
  activeTurnId: undefined,
  awaitsProviderToolResult: false,
  blocked: false,
  endingStepCommitted: false,
  hasQueuedClientContext: false,
  hasQueuedTurnInput: false,
  queuedMessagePresent: false,
  runnableProgramId: undefined,
  workingTaskIds: [],
};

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

export function isTerminalEffect(effect: KernelEffect): boolean {
  return (
    effect.kind === "done" ||
    effect.kind === "park" ||
    effect.kind === "yield_queued" ||
    effect.kind === "hold" ||
    effect.kind === "settle_turn"
  );
}

function done(state: KernelState): AdvanceResult {
  return { effect: { kind: "done" }, state: { ...state, phase: "done" } };
}

function proceedAfterDecisions(state: KernelState): AdvanceResult {
  const { snapshot } = state;
  const steered = state.hasTurnMessages || snapshot.queuedMessagePresent;
  if (snapshot.runnableProgramId !== undefined) {
    if (!steered) {
      return {
        effect: { kind: "run_program", programId: snapshot.runnableProgramId },
        state: { ...state, phase: "awaiting_program" },
      };
    }
    return {
      effect: { kind: "stop_program", programId: snapshot.runnableProgramId },
      state: { ...state, phase: "awaiting_program_stop" },
    };
  }
  if (snapshot.blocked) {
    return {
      effect: { kind: "park", queueCompactInput: false },
      state: { ...state, phase: "done" },
    };
  }
  if (snapshot.hasQueuedTurnInput && !snapshot.awaitsProviderToolResult) {
    return {
      effect: { kind: "yield_queued" },
      state: { ...state, phase: "done" },
    };
  }
  const endsTurn = state.runtimeEndsTurn || snapshot.endingStepCommitted;
  if (endsTurn && !state.hasTurnMessages && !snapshot.hasQueuedTurnInput) {
    if (snapshot.workingTaskIds.length > 0) {
      return {
        effect: { kind: "hold", taskIds: snapshot.workingTaskIds },
        state: { ...state, phase: "done" },
      };
    }
    return {
      effect: { kind: "settle_turn" },
      state: { ...state, phase: "done" },
    };
  }
  if (
    snapshot.hasQueuedClientContext &&
    !(snapshot.awaitsProviderToolResult && snapshot.hasQueuedTurnInput)
  ) {
    return {
      effect: { kind: "take_queued_client_context" },
      state: { ...state, phase: "awaiting_client_context" },
    };
  }
  return {
    effect: { kind: "call_model" },
    state: { ...state, phase: "awaiting_model" },
  };
}

export function advance(state: KernelState, event: KernelEvent): AdvanceResult {
  switch (state.phase) {
    case "enter": {
      if (event.type !== "step_entered") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      if (state.mode === "clear_only") {
        return {
          effect: { kind: "clear_context" },
          state: { ...state, phase: "awaiting_clear" },
        };
      }
      if (state.mode === "compact_only") {
        return {
          effect: { kind: "compact_history" },
          state: { ...state, phase: "awaiting_compact" },
        };
      }
      return {
        effect: { kind: "settle_runtime_work" },
        state: { ...state, phase: "awaiting_runtime" },
      };
    }

    case "awaiting_clear": {
      if (event.type !== "context_cleared") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return done(state);
    }

    case "awaiting_compact": {
      if (event.type !== "history_compacted") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return done(state);
    }

    case "awaiting_runtime": {
      if (event.type !== "runtime_settled") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = {
        ...state,
        runtimeEndsTurn: event.endsTurn,
        runtimeWaited: event.waited,
        snapshot: event.snapshot,
      };
      if (event.ended) return done(nextState);
      return {
        effect: { kind: "admit_human_input", takeQueued: !event.waited },
        state: { ...nextState, phase: "awaiting_intake" },
      };
    }

    case "awaiting_intake": {
      if (event.type !== "human_input_admitted") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = {
        ...state,
        consumedMessage: event.consumedMessage,
        opensTurn: event.opensTurn,
        snapshot: event.snapshot,
      };
      if (event.stopped) return done(nextState);
      return {
        effect: { kind: "settle_human_input" },
        state: { ...nextState, phase: "awaiting_settle" },
      };
    }

    case "awaiting_settle": {
      if (event.type !== "human_input_settled") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const { snapshot } = event;
      const nextState: KernelState = {
        ...state,
        approvedCount: event.approvedCount,
        settledApprovals: event.settledApprovals,
        snapshot,
      };
      const queueTurnInputFirst =
        event.approvedCount > 0 ||
        event.settledApprovals ||
        (snapshot.awaitsProviderToolResult && snapshot.activeTurnId !== undefined);
      if (
        event.approvedCount === 0 &&
        snapshot.runnableProgramId === undefined &&
        snapshot.blocked
      ) {
        return {
          effect: { kind: "park", queueCompactInput: true, queueTurnInputFirst },
          state: { ...nextState, phase: "done" },
        };
      }
      return {
        effect: { kind: "prepare_turn_input", queueTurnInputFirst },
        state: { ...nextState, phase: "awaiting_turn_input" },
      };
    }

    case "awaiting_turn_input": {
      if (event.type !== "turn_input_prepared") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = {
        ...state,
        hasDeliveries: event.hasDeliveries,
        hasTurnMessages: event.hasTurnMessages,
        snapshot: event.snapshot,
      };
      if (state.opensTurn) {
        return {
          effect: { kind: "open_turn" },
          state: { ...nextState, phase: "awaiting_open_turn" },
        };
      }
      if (event.hasDeliveries) {
        return {
          effect: { kind: "join_deliveries" },
          state: { ...nextState, phase: "awaiting_open_turn" },
        };
      }
      if (event.snapshot.activeTurnId === undefined) {
        return done(nextState);
      }
      return {
        effect: { kind: "check_hook_failure" },
        state: { ...nextState, phase: "awaiting_hook_check" },
      };
    }

    case "awaiting_open_turn": {
      if (event.type !== "turn_opened") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = { ...state, snapshot: event.snapshot };
      if (event.failed) return done(nextState);
      if (!state.opensTurn && event.snapshot.activeTurnId === undefined) {
        return done(nextState);
      }
      return {
        effect: { kind: "check_hook_failure" },
        state: { ...nextState, phase: "awaiting_hook_check" },
      };
    }

    case "awaiting_hook_check": {
      if (event.type !== "hook_checked") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = { ...state, snapshot: event.snapshot };
      if (event.failed) return done(nextState);
      return {
        effect: { kind: "apply_human_decisions" },
        state: { ...nextState, phase: "awaiting_decisions" },
      };
    }

    case "awaiting_decisions": {
      if (event.type !== "human_decisions_applied") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      const nextState: KernelState = { ...state, snapshot: event.snapshot };
      if (event.stopped) return done(nextState);
      return proceedAfterDecisions(nextState);
    }

    case "awaiting_program_stop": {
      if (event.type !== "program_stopped") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return proceedAfterDecisions({ ...state, snapshot: event.snapshot });
    }

    case "awaiting_program": {
      if (event.type !== "program_completed") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return done(state);
    }

    case "awaiting_client_context": {
      if (event.type !== "client_context_taken") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return {
        effect: { kind: "call_model" },
        state: { ...state, phase: "awaiting_model" },
      };
    }

    case "awaiting_model": {
      if (event.type !== "model_completed") {
        throw new Error(`Unexpected event "${event.type}" in phase "${state.phase}".`);
      }
      return done(state);
    }

    case "done": {
      throw new Error(`Cannot advance a completed kernel state with event "${event.type}".`);
    }
  }
}
