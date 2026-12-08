import { describe, expect, it, vi } from "vitest";
import { runKernel, type WorkEffectHandlers } from "#execution/kernel-host.js";
import {
  advance,
  EMPTY_SNAPSHOT,
  initialKernelState,
  type KernelEffect,
  type KernelEvent,
  type KernelSnapshot,
} from "#kernel/index.js";

function snap(overrides: Partial<KernelSnapshot> = {}): KernelSnapshot {
  return { ...EMPTY_SNAPSHOT, ...overrides };
}

function replay(
  mode: "normal" | "clear_only" | "compact_only" | "direct_reply",
  steps: readonly { readonly event: KernelEvent; readonly snapshot?: KernelSnapshot }[],
): KernelEffect[] {
  let state = initialKernelState(mode);
  const effects: KernelEffect[] = [];
  const first = advance(state, { type: "step_entered" });
  effects.push(first.effect);
  state = first.state;
  for (const { event, snapshot } of steps) {
    const next = advance(state, event, snapshot ?? state.snapshot);
    effects.push(next.effect);
    state = next.state;
  }
  return effects;
}

describe("kernel/advance", () => {
  it("routes clear_only, compact_only, and direct_reply straight to terminal effects", () => {
    expect(replay("clear_only", [])).toEqual([{ kind: "clear_context" }]);
    expect(replay("compact_only", [])).toEqual([{ kind: "compact_history" }]);
    expect(replay("direct_reply", [])).toEqual([{ kind: "direct_reply" }]);
  });

  it("walks a normal turn from runtime settlement through call_model", () => {
    const active = snap({ activeTurnId: "t-1" });
    const effects = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: active,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: true,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: true, hasTurnMessages: true, type: "turn_input_prepared" } },
      { event: { failed: false, type: "turn_opened" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(effects).toEqual([
      { kind: "settle_runtime_work" },
      { kind: "admit_human_input", takeQueued: true },
      { kind: "settle_human_input" },
      { kind: "prepare_turn_input", queueTurnInputFirst: false },
      { kind: "open_turn" },
      { kind: "check_hook_failure" },
      { kind: "apply_human_decisions" },
      { kind: "call_model", takeQueuedClientContext: false },
    ]);
  });

  it("parks immediately with earliest wakeAt when blocked and no runnable continuation exists", () => {
    const waiting = snap({
      activeTurnId: "t-1",
      blocked: true,
      continuations: [
        {
          callId: "c-1",
          kind: "durable-tool",
          onSteer: "keep",
          version: 1,
          waiting: { wakeAt: 5_000 },
        },
        {
          callId: "c-2",
          kind: "durable-tool",
          onSteer: "keep",
          version: 1,
          waiting: { wakeAt: 2_000 },
        },
      ],
    });
    const effects = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: true },
        snapshot: waiting,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
    ]);
    expect(effects).toEqual([
      { kind: "settle_runtime_work" },
      { kind: "admit_human_input", takeQueued: false },
      { kind: "settle_human_input" },
      { kind: "park", queueCompactInput: true, queueTurnInputFirst: false, wakeAt: 2_000 },
    ]);
  });

  it("stops on HOOK_FAILED without applying human decisions or calling the model", () => {
    const active = snap({ activeTurnId: "t-1" });
    const effects = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: active,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: true, type: "hook_checked" } },
    ]);
    expect(effects.at(-1)).toEqual({ kind: "done" });
  });

  it("resumes a runnable continuation when not steered, and drains cancelable continuations when steered", () => {
    const c1 = { callId: "prog-1", kind: "code-mode", onSteer: "cancel" as const, version: 1 };
    const c2 = { callId: "prog-2", kind: "code-mode", onSteer: "cancel" as const, version: 1 };
    const withOne = snap({ activeTurnId: "t-1", continuations: [c1] });

    const resumed = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: withOne,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(resumed.at(-1)).toEqual({
      callId: "prog-1",
      continuationKind: "code-mode",
      kind: "resume_continuation",
    });

    const steered = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: withOne,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: true, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
      {
        event: { type: "continuation_cancelled" },
        snapshot: snap({ activeTurnId: "t-1", continuations: [c2] }),
      },
      { event: { type: "continuation_cancelled" }, snapshot: snap({ activeTurnId: "t-1" }) },
    ]);
    expect(steered.slice(-3)).toEqual([
      { callId: "prog-1", continuationKind: "code-mode", kind: "cancel_continuation" },
      { callId: "prog-2", continuationKind: "code-mode", kind: "cancel_continuation" },
      { kind: "call_model", takeQueuedClientContext: false },
    ]);
  });

  it("holds when a turn ends with working background tasks, and settles once tasks finish", () => {
    const withTasks = snap({ activeTurnId: "t-1", workingTaskIds: ["task-1"] });
    const held = replay("normal", [
      {
        event: { ended: false, endsTurn: true, type: "runtime_settled", waited: true },
        snapshot: withTasks,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(held.at(-1)).toEqual({ kind: "hold", taskIds: ["task-1"] });

    const settled = replay("normal", [
      {
        event: { ended: false, endsTurn: true, type: "runtime_settled", waited: true },
        snapshot: snap({ activeTurnId: "t-1" }),
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(settled.at(-1)).toEqual({ kind: "settle_turn" });

    const committedEnding = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: snap({
          activeTurnId: "t-1",
          endingStepCommitted: true,
          hasQueuedClientContext: true,
        }),
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(committedEnding.at(-1)).toEqual({ kind: "settle_turn" });

    const steeredEnding = replay("normal", [
      {
        event: { ended: false, endsTurn: true, type: "runtime_settled", waited: true },
        snapshot: snap({ activeTurnId: "t-1", hasQueuedClientContext: true }),
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: true, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(steeredEnding.at(-1)).toEqual({ kind: "call_model", takeQueuedClientContext: true });
  });

  it("yields queued turn input unless awaiting a provider tool result", () => {
    const queued = snap({ activeTurnId: "t-1", hasQueuedTurnInput: true });
    const yielded = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: queued,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(yielded.at(-1)).toEqual({ kind: "yield_queued" });

    const awaitingProvider = snap({
      activeTurnId: "t-1",
      awaitsProviderToolResult: true,
      hasQueuedClientContext: true,
      hasQueuedTurnInput: true,
    });
    const continued = replay("normal", [
      {
        event: { ended: false, endsTurn: false, type: "runtime_settled", waited: false },
        snapshot: awaitingProvider,
      },
      {
        event: {
          consumedMessage: false,
          opensTurn: false,
          stopped: false,
          type: "human_input_admitted",
        },
      },
      { event: { approvedCount: 0, settledApprovals: false, type: "human_input_settled" } },
      { event: { hasDeliveries: false, hasTurnMessages: false, type: "turn_input_prepared" } },
      { event: { failed: false, type: "hook_checked" } },
      { event: { stopped: false, type: "human_decisions_applied" } },
    ]);
    expect(continued.at(-1)).toEqual({ kind: "call_model", takeQueuedClientContext: false });
  });

  it("rejects out-of-order events in strict phase transitions", () => {
    const state = initialKernelState("normal");
    expect(() => advance(state, { failed: false, type: "hook_checked" })).toThrow(
      /Unexpected event "hook_checked" in phase "enter"/,
    );
  });

  it("runs a full turn through runKernel and notifies the observer", async () => {
    const unexpected = vi.fn(async () => {
      throw new Error("unexpected handler");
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
    const result = await runKernel(
      initialKernelState("compact_only"),
      handlers,
      () => EMPTY_SNAPSHOT,
      {
        onTransition(prev, event, _next, effect) {
          trace.push(`${prev.phase}+${event.type}->${effect.kind}`);
        },
      },
    );
    expect(result.terminal).toEqual({ kind: "compact_history" });
    expect(trace).toEqual(["enter+step_entered->compact_history"]);
    expect(unexpected).not.toHaveBeenCalled();
  });
});
