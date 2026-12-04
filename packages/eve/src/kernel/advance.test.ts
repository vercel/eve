import { describe, expect, it, vi } from "vitest";

import {
  advance,
  EMPTY_SNAPSHOT,
  initialKernelState,
  runKernel,
  type KernelEffect,
  type KernelEvent,
  type KernelSnapshot,
  type WorkEffectHandlers,
} from "#kernel/index.js";

function snap(overrides: Partial<KernelSnapshot> = {}): KernelSnapshot {
  return { ...EMPTY_SNAPSHOT, ...overrides };
}

function replay(
  mode: "normal" | "clear_only" | "compact_only",
  events: readonly KernelEvent[],
): readonly KernelEffect[] {
  let state = initialKernelState(mode);
  const effects: KernelEffect[] = [];
  for (const event of [{ type: "step_entered" as const }, ...events]) {
    const result = advance(state, event);
    state = result.state;
    effects.push(result.effect);
  }
  return effects;
}

describe("kernel state machine (advance)", () => {
  it("routes clear_only and compact_only directly to terminal effects", () => {
    expect(replay("clear_only", [])).toEqual([{ kind: "clear_context" }]);
    expect(replay("compact_only", [])).toEqual([{ kind: "compact_history" }]);
  });

  it("walks a full normal turn from intake through open_turn to call_model", () => {
    const effects = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: false, snapshot: snap() },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: true,
        snapshot: snap(),
      },
      { type: "human_input_settled", approvedCount: 0, settledApprovals: false, snapshot: snap() },
      {
        type: "turn_input_prepared",
        hasTurnMessages: true,
        hasDeliveries: true,
        snapshot: snap(),
      },
      { type: "turn_opened", failed: false, snapshot: snap({ activeTurnId: "t-1" }) },
      { type: "hook_checked", failed: false, snapshot: snap({ activeTurnId: "t-1" }) },
      {
        type: "human_decisions_applied",
        stopped: false,
        snapshot: snap({ activeTurnId: "t-1", hasQueuedClientContext: true }),
      },
    ]);

    expect(effects).toEqual([
      { kind: "settle_runtime_work" },
      { kind: "admit_human_input", takeQueued: true },
      { kind: "settle_human_input" },
      { kind: "prepare_turn_input", queueTurnInputFirst: false },
      { kind: "open_turn" },
      { kind: "check_hook_failure" },
      { kind: "apply_human_decisions" },
      { kind: "call_model", takeQueuedClientContext: true },
    ]);
  });

  it("parks with queueCompactInput when blocked with no approved calls or runnable program", () => {
    const effects = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: true, snapshot: snap() },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: true,
        opensTurn: false,
        snapshot: snap({ activeTurnId: "t-1", blocked: true }),
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: snap({ activeTurnId: "t-1", blocked: true }),
      },
    ]);

    expect(effects).toEqual([
      { kind: "settle_runtime_work" },
      { kind: "admit_human_input", takeQueued: false },
      { kind: "settle_human_input" },
      { kind: "park", queueCompactInput: true, queueTurnInputFirst: false },
    ]);
  });

  it("stops before apply_human_decisions and call_model when check_hook_failure reports failure", () => {
    const effects = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: false, snapshot: snap() },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: true,
        snapshot: snap(),
      },
      { type: "human_input_settled", approvedCount: 0, settledApprovals: false, snapshot: snap() },
      {
        type: "turn_input_prepared",
        hasTurnMessages: true,
        hasDeliveries: false,
        snapshot: snap(),
      },
      { type: "turn_opened", failed: false, snapshot: snap({ activeTurnId: "t-1" }) },
      { type: "hook_checked", failed: true, snapshot: snap({ activeTurnId: "t-1" }) },
    ]);

    expect(effects.at(-1)).toEqual({ kind: "done" });
    expect(effects).not.toContainEqual({ kind: "apply_human_decisions" });
  });

  it("resumes a runnable continuation when not steered, and drains cancellable continuations when steered", () => {
    const codeMode = (callId: string) => ({
      callId,
      kind: "code-mode",
      onSteer: "cancel" as const,
      version: 1,
    });
    const withProg = snap({ activeTurnId: "t-1", continuations: [codeMode("prog-1")] });
    const unsteered = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: false, snapshot: withProg },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: withProg,
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: withProg,
      },
      {
        type: "turn_input_prepared",
        hasTurnMessages: false,
        hasDeliveries: false,
        snapshot: withProg,
      },
      { type: "hook_checked", failed: false, snapshot: withProg },
      { type: "human_decisions_applied", stopped: false, snapshot: withProg },
    ]);
    expect(unsteered.at(-1)).toEqual({
      callId: "prog-1",
      continuationKind: "code-mode",
      kind: "resume_continuation",
    });

    const steered = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: false, snapshot: withProg },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: withProg,
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: withProg,
      },
      {
        type: "turn_input_prepared",
        hasTurnMessages: true,
        hasDeliveries: false,
        snapshot: withProg,
      },
      { type: "hook_checked", failed: false, snapshot: withProg },
      { type: "human_decisions_applied", stopped: false, snapshot: withProg },
      {
        type: "continuation_cancelled",
        snapshot: snap({ activeTurnId: "t-1", continuations: [codeMode("prog-2")] }),
      },
      { type: "continuation_cancelled", snapshot: snap({ activeTurnId: "t-1" }) },
    ]);
    expect(steered.slice(-3)).toEqual([
      { callId: "prog-1", continuationKind: "code-mode", kind: "cancel_continuation" },
      { callId: "prog-2", continuationKind: "code-mode", kind: "cancel_continuation" },
      { kind: "call_model", takeQueuedClientContext: false },
    ]);
  });

  it("keeps onSteer: keep continuations running across steering and surfaces wakeAt on park", () => {
    const detached = {
      callId: "tool-1",
      kind: "portable-tool",
      onSteer: "keep" as const,
      version: 1,
      waiting: { wakeAt: 1_700_000_000_000 },
    };
    const steered = replay("normal", [
      {
        type: "runtime_settled",
        ended: false,
        endsTurn: false,
        waited: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
      {
        type: "turn_input_prepared",
        hasTurnMessages: true,
        hasDeliveries: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
      {
        type: "hook_checked",
        failed: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
      {
        type: "human_decisions_applied",
        stopped: false,
        snapshot: snap({ activeTurnId: "t-1", continuations: [detached] }),
      },
    ]);
    expect(steered.at(-1)).toEqual({ kind: "call_model", takeQueuedClientContext: false });

    const parked = replay("normal", [
      {
        type: "runtime_settled",
        ended: false,
        endsTurn: false,
        waited: false,
        snapshot: snap({ activeTurnId: "t-1", blocked: true, continuations: [detached] }),
      },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: snap({ activeTurnId: "t-1", blocked: true, continuations: [detached] }),
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: snap({ activeTurnId: "t-1", blocked: true, continuations: [detached] }),
      },
    ]);
    expect(parked.at(-1)).toEqual({
      kind: "park",
      queueCompactInput: true,
      queueTurnInputFirst: false,
      wakeAt: 1_700_000_000_000,
    });
  });

  it("holds on working tasks or settles turn when endsTurn applies without new input", () => {
    const withTasks = snap({ activeTurnId: "t-1", workingTaskIds: ["task-1"] });
    const held = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: true, waited: false, snapshot: withTasks },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: withTasks,
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: withTasks,
      },
      {
        type: "turn_input_prepared",
        hasTurnMessages: false,
        hasDeliveries: false,
        snapshot: withTasks,
      },
      { type: "hook_checked", failed: false, snapshot: withTasks },
      { type: "human_decisions_applied", stopped: false, snapshot: withTasks },
    ]);
    expect(held.at(-1)).toEqual({ kind: "hold", taskIds: ["task-1"] });

    const settled = replay("normal", [
      {
        type: "runtime_settled",
        ended: false,
        endsTurn: true,
        waited: false,
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      {
        type: "human_input_settled",
        approvedCount: 0,
        settledApprovals: false,
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      {
        type: "turn_input_prepared",
        hasTurnMessages: false,
        hasDeliveries: false,
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      { type: "hook_checked", failed: false, snapshot: snap({ activeTurnId: "t-1" }) },
      {
        type: "human_decisions_applied",
        stopped: false,
        snapshot: snap({ activeTurnId: "t-1" }),
      },
    ]);
    expect(settled.at(-1)).toEqual({ kind: "settle_turn" });
  });

  it("yields queued turn input when not awaiting a provider tool result", () => {
    const queued = snap({ activeTurnId: "t-1", hasQueuedTurnInput: true });
    const effects = replay("normal", [
      { type: "runtime_settled", ended: false, endsTurn: false, waited: false, snapshot: queued },
      {
        type: "human_input_admitted",
        stopped: false,
        consumedMessage: false,
        opensTurn: false,
        snapshot: queued,
      },
      { type: "human_input_settled", approvedCount: 0, settledApprovals: false, snapshot: queued },
      {
        type: "turn_input_prepared",
        hasTurnMessages: false,
        hasDeliveries: false,
        snapshot: queued,
      },
      { type: "hook_checked", failed: false, snapshot: queued },
      { type: "human_decisions_applied", stopped: false, snapshot: queued },
    ]);
    expect(effects.at(-1)).toEqual({ kind: "yield_queued" });
  });

  it("runs the effect loop and reports every transition to the observer", async () => {
    const unexpected = vi.fn(async (): Promise<KernelEvent> => {
      throw new Error("unexpected effect");
    });
    const handlers: WorkEffectHandlers = {
      admit_human_input: unexpected,
      apply_human_decisions: unexpected,
      cancel_continuation: unexpected,
      check_hook_failure: unexpected,
      join_deliveries: unexpected,
      open_turn: unexpected,
      prepare_turn_input: unexpected,
      settle_human_input: unexpected,
      settle_runtime_work: unexpected,
    };
    const trace: string[] = [];

    const result = await runKernel(initialKernelState("compact_only"), handlers, {
      onTransition(_prev, event, _next, effect) {
        trace.push(`${event.type}->${effect.kind}`);
      },
    });

    expect(result.terminal).toEqual({ kind: "compact_history" });
    expect(trace).toEqual(["step_entered->compact_history"]);
  });
});
