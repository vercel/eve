import { describe, expect, it } from "vitest";

import {
  decideNext,
  parksBeforeTurn,
  queueTurnInputFirst,
  type KernelSnapshot,
} from "#kernel/decide.js";

const idle: KernelSnapshot = {
  activeTurnId: "turn-1",
  awaitsProviderToolResult: false,
  blocked: false,
  continuations: [],
  endingStepCommitted: false,
  hasQueuedClientContext: false,
  hasQueuedTurnInput: false,
  queuedMessagePresent: false,
  workingTaskIds: [],
};
const step = { hasTurnMessages: true, runtimeEndsTurn: false };
const sleeping = { callId: "c1", kind: "builtin-durable", onSteer: "keep", version: 1 } as const;

describe("kernel/decide", () => {
  it("parks before the turn with the earliest wakeAt when blocked and nothing is runnable", () => {
    const blocked = {
      ...idle,
      blocked: true,
      continuations: [
        { ...sleeping, waiting: { wakeAt: 9_000 } },
        { ...sleeping, callId: "c2", waiting: { wakeAt: 5_000 } },
      ],
    };
    expect(parksBeforeTurn(blocked, 0)).toBe(true);
    expect(parksBeforeTurn(blocked, 1)).toBe(false);
    expect(decideNext(blocked, { ...step, hasTurnMessages: false })).toEqual({
      kind: "park",
      wakeAt: 5_000,
    });
    expect(queueTurnInputFirst(idle, { approvedCount: 1, settledApprovals: false })).toBe(true);
    expect(
      queueTurnInputFirst(
        { ...idle, awaitsProviderToolResult: true },
        {
          approvedCount: 0,
          settledApprovals: false,
        },
      ),
    ).toBe(true);
  });

  it("resumes a runnable continuation unless steered, and cancels cancelable ones when steered", () => {
    const program = { callId: "p1", kind: "code-mode", onSteer: "cancel", version: 1 } as const;
    expect(
      decideNext({ ...idle, continuations: [program] }, { ...step, hasTurnMessages: false }),
    ).toEqual({
      callId: "p1",
      continuationKind: "code-mode",
      kind: "resume_continuation",
      requeueTurnInput: false,
    });
    expect(decideNext({ ...idle, continuations: [program] }, step)).toEqual({
      callId: "p1",
      continuationKind: "code-mode",
      kind: "cancel_continuation",
    });
  });

  it("finishes a runnable keep continuation before a steering message, requeueing the message", () => {
    expect(decideNext({ ...idle, continuations: [sleeping] }, step)).toEqual({
      callId: "c1",
      continuationKind: "builtin-durable",
      kind: "resume_continuation",
      requeueTurnInput: true,
    });
  });

  it("holds an ending turn on working tasks, and settles once they finish", () => {
    const ending = { hasTurnMessages: false, runtimeEndsTurn: true };
    expect(decideNext({ ...idle, workingTaskIds: ["t1"] }, ending)).toEqual({
      kind: "hold",
      taskIds: ["t1"],
    });
    expect(decideNext(idle, ending)).toEqual({ kind: "settle_turn" });
    expect(decideNext({ ...idle, endingStepCommitted: true }, ending)).toEqual({
      kind: "settle_turn",
    });
  });

  it("yields queued turn input unless a provider tool result is awaited", () => {
    const queued = { ...idle, hasQueuedClientContext: true, hasQueuedTurnInput: true };
    expect(decideNext(queued, step)).toEqual({ kind: "yield_queued" });
    expect(decideNext({ ...queued, awaitsProviderToolResult: true }, step)).toEqual({
      kind: "call_model",
      takeQueuedClientContext: false,
    });
    expect(decideNext({ ...idle, hasQueuedClientContext: true }, step)).toEqual({
      kind: "call_model",
      takeQueuedClientContext: true,
    });
  });

  it("emits detach_continuation, cancel_continuation, or parks according to steerActions", () => {
    const bgTool = {
      callId: "b1",
      canBackground: true,
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 9_000 },
    } as const;
    const wfTool = {
      callId: "w1",
      canBackground: true,
      kind: "workflow-tool",
      onSteer: "cancel",
      version: 1,
      waiting: { hookTokens: ["hook-1"] },
    } as const;
    expect(
      decideNext(
        { ...idle, blocked: true, continuations: [bgTool], steerActions: { b1: "background" } },
        step,
      ),
    ).toEqual({
      callId: "b1",
      continuationKind: "builtin-durable",
      kind: "detach_continuation",
    });
    expect(
      decideNext(
        { ...idle, blocked: true, continuations: [bgTool], steerActions: { b1: "cancel" } },
        step,
      ),
    ).toEqual({
      callId: "b1",
      continuationKind: "builtin-durable",
      kind: "cancel_continuation",
    });
    expect(
      decideNext(
        { ...idle, blocked: true, continuations: [wfTool], steerActions: { w1: "keep" } },
        step,
      ),
    ).toEqual({
      kind: "park",
      wakeAt: undefined,
    });
    expect(
      decideNext(
        { ...idle, blocked: true, continuations: [wfTool], steerActions: { w1: "background" } },
        step,
      ),
    ).toEqual({
      callId: "w1",
      continuationKind: "workflow-tool",
      kind: "detach_continuation",
    });
  });

  it("calls the model foreground-first when steered and only runnable detached continuations remain", () => {
    const detachedRunnable = {
      callId: "cm-1",
      detached: true as const,
      kind: "builtin-durable",
      onSteer: "keep" as const,
      version: 1,
    };
    expect(decideNext({ ...idle, continuations: [detachedRunnable] }, step)).toEqual({
      kind: "call_model",
      takeQueuedClientContext: false,
    });
    expect(
      decideNext(
        { ...idle, continuations: [detachedRunnable] },
        { ...step, hasTurnMessages: false },
      ),
    ).toEqual({
      callId: "cm-1",
      continuationKind: "builtin-durable",
      kind: "resume_continuation",
      requeueTurnInput: false,
    });
    const fgParked = { ...sleeping, callId: "fg-1", waiting: { wakeAt: 9_000 } };
    expect(decideNext({ ...idle, continuations: [fgParked, detachedRunnable] }, step)).toEqual({
      callId: "cm-1",
      continuationKind: "builtin-durable",
      kind: "resume_continuation",
      requeueTurnInput: true,
    });
  });

  it("resumes woken detached continuations before calling the model when steered so ephemeral wakes are not dropped", () => {
    const wokenDetached = {
      callId: "wf-1",
      detached: true as const,
      kind: "workflow-tool",
      onSteer: "keep" as const,
      version: 1,
      woken: true as const,
    };
    expect(decideNext({ ...idle, continuations: [wokenDetached] }, step)).toEqual({
      callId: "wf-1",
      continuationKind: "workflow-tool",
      kind: "resume_continuation",
      requeueTurnInput: true,
    });
  });
});
