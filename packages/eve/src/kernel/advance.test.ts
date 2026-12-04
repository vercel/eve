import { describe, expect, it, vi } from "vitest";

import {
  advance,
  composeHandlers,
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
  it("routes clear_only directly to clear_context and done", () => {
    expect(replay("clear_only", [{ type: "context_cleared" }])).toEqual([
      { kind: "clear_context" },
      { kind: "done" },
    ]);
  });

  it("routes compact_only directly to compact_history and done", () => {
    expect(replay("compact_only", [{ type: "history_compacted" }])).toEqual([
      { kind: "compact_history" },
      { kind: "done" },
    ]);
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
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      { type: "model_completed" },
    ]);

    expect(effects).toEqual([
      { kind: "settle_runtime_work" },
      { kind: "admit_human_input", takeQueued: true },
      { kind: "settle_human_input" },
      { kind: "prepare_turn_input", queueTurnInputFirst: false },
      { kind: "open_turn" },
      { kind: "check_hook_failure" },
      { kind: "apply_human_decisions" },
      { kind: "call_model" },
      { kind: "done" },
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
    expect(effects).not.toContainEqual({ kind: "call_model" });
  });

  it("resumes a runnable program when not steered, and drains all programs via stop_program when steered", () => {
    const withProg = snap({ activeTurnId: "t-1", runnableProgramId: "prog-1" });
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
      { type: "program_completed" },
    ]);
    expect(unsteered.slice(-2)).toEqual([
      { kind: "run_program", programId: "prog-1" },
      { kind: "done" },
    ]);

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
        type: "program_stopped",
        snapshot: snap({ activeTurnId: "t-1", runnableProgramId: "prog-2" }),
      },
      { type: "program_stopped", snapshot: snap({ activeTurnId: "t-1" }) },
      { type: "model_completed" },
    ]);
    expect(steered.slice(-4)).toEqual([
      { kind: "stop_program", programId: "prog-1" },
      { kind: "stop_program", programId: "prog-2" },
      { kind: "call_model" },
      { kind: "done" },
    ]);
  });

  it("holds on working tasks or settles turn when endsTurn applies without new input", () => {
    const withTasks = snap({ activeTurnId: "t-1", workingTaskIds: ["task-1"] });
    const held = replay("normal", [
      {
        type: "runtime_settled",
        ended: false,
        endsTurn: true,
        waited: false,
        snapshot: withTasks,
      },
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

  it("supports swapping compaction, code-mode, or model execution via composeHandlers without touching the kernel", async () => {
    const unexpected = vi.fn(async (): Promise<KernelEvent> => {
      throw new Error("unexpected effect");
    });
    const base: WorkEffectHandlers = {
      admit_human_input: unexpected,
      apply_human_decisions: unexpected,
      call_model: unexpected,
      check_hook_failure: unexpected,
      clear_context: unexpected,
      compact_history: unexpected,
      join_deliveries: unexpected,
      open_turn: unexpected,
      prepare_turn_input: unexpected,
      run_program: unexpected,
      settle_human_input: unexpected,
      settle_runtime_work: unexpected,
      stop_program: unexpected,
      take_queued_client_context: unexpected,
    };
    const customCompact = vi.fn(async () => ({ type: "history_compacted" as const }));
    const trace: string[] = [];

    const result = await runKernel(
      initialKernelState("compact_only"),
      composeHandlers(base, { compact_history: customCompact }),
      {
        onTransition(_prev, event, _next, effect) {
          trace.push(`${event.type}->${effect.kind}`);
        },
      },
    );

    expect(customCompact).toHaveBeenCalledTimes(1);
    expect(result.terminal).toEqual({ kind: "done" });
    expect(trace).toEqual(["step_entered->compact_history", "history_compacted->done"]);
  });
});
