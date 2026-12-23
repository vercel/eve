import { describe, expect, it } from "vitest";

import {
  continuationWakeAt,
  earliestWakeAt,
  hasRunnableContinuation,
  holdingDetachedTaskIds,
  nextContinuationForStep,
  type ContinuationSummary,
} from "#kernel/continuation.js";

const codeMode: ContinuationSummary = {
  callId: "c-code",
  kind: "code-mode",
  onSteer: "cancel",
  version: 1,
};

const waitingTool: ContinuationSummary = {
  callId: "c-wait",
  kind: "portable-tool",
  onSteer: "keep",
  version: 1,
  waiting: { hookTokens: ["tok-1"] },
};

const earlierWait: ContinuationSummary = {
  callId: "c-early",
  kind: "portable-tool",
  onSteer: "keep",
  version: 1,
  waiting: { wakeAt: 1_000 },
};

describe("ToolContinuation helpers", () => {
  it("picks cancellable continuations when steered and ignores onSteer: keep", () => {
    expect(nextContinuationForStep([waitingTool, codeMode], { steered: true })).toEqual({
      action: "cancel",
      continuation: codeMode,
    });
    expect(nextContinuationForStep([waitingTool], { steered: true })).toBeUndefined();
  });

  it("resumes only runnable continuations (without waiting) when not steered", () => {
    expect(nextContinuationForStep([waitingTool], { steered: false })).toBeUndefined();
    expect(nextContinuationForStep([waitingTool, codeMode], { steered: false })).toEqual({
      action: "resume",
      continuation: codeMode,
    });
    expect(hasRunnableContinuation([waitingTool])).toBe(false);
    expect(hasRunnableContinuation([waitingTool, codeMode])).toBe(true);
  });

  it("returns the earliest wakeAt across waiting continuations", () => {
    const laterWait = { ...earlierWait, callId: "c-late", waiting: { wakeAt: 2_000 } };
    const askWait: ContinuationSummary = {
      callId: "c-ask",
      kind: "builtin-durable",
      onSteer: "cancel",
      version: 1,
      waiting: { askIds: ["ask-1"] },
    };
    expect(earliestWakeAt([codeMode, askWait])).toBeUndefined();
    expect(earliestWakeAt([waitingTool, askWait, laterWait, earlierWait, codeMode])).toBe(1_000);
    const askWithDeadline: ContinuationSummary = {
      ...askWait,
      waiting: { askIds: ["ask-1"], wakeAt: 750 },
    };
    const hookWithDeadline: ContinuationSummary = {
      ...waitingTool,
      waiting: { hookTokens: ["tok-1"], wakeAt: 500 },
    };
    expect(continuationWakeAt(askWithDeadline)).toBe(750);
    expect(continuationWakeAt(hookWithDeadline)).toBe(500);
    expect(earliestWakeAt([laterWait, askWithDeadline])).toBe(750);
    expect(earliestWakeAt([laterWait, askWithDeadline, hookWithDeadline])).toBe(500);
  });

  it("collects holding detached task IDs with holdsTurn defaulting to true", () => {
    const holding: ContinuationSummary = {
      callId: "call-bash-1",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      task: { holdsTurn: true, taskId: "task-bash-1", taskKind: "tool", toolName: "bash" },
      version: 1,
    };
    const nonHolding: ContinuationSummary = {
      callId: "call-bg-2",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      task: { holdsTurn: false, taskId: "task-bg-2", taskKind: "tool", toolName: "bg" },
      version: 1,
    };
    expect(holdingDetachedTaskIds([codeMode, holding, nonHolding])).toEqual(["task-bash-1"]);
  });

  it("detaches background ancestors before cancelling inner continuations when steered", () => {
    const innerWorkflow: ContinuationSummary = {
      callId: "inner-wf",
      kind: "workflow-tool",
      onSteer: "cancel",
      version: 1,
      waiting: { hookTokens: ["wf-1"] },
    };
    const outerCodeMode: ContinuationSummary = {
      callId: "outer-cm",
      canBackground: true,
      kind: "builtin-durable",
      onSteer: "cancel",
      version: 1,
      waiting: { hookTokens: ["batch:outer-cm"] },
    };
    expect(
      nextContinuationForStep([innerWorkflow, outerCodeMode], {
        steerActions: { "inner-wf": "cancel", "outer-cm": "background" },
        steered: true,
      }),
    ).toEqual({
      action: "detach",
      continuation: outerCodeMode,
    });
  });

  it("does not let non-woken detached continuations preempt foreground keep continuations when steered", () => {
    const detachedNotWoken: ContinuationSummary = {
      callId: "det-1",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
    };
    const detachedWoken: ContinuationSummary = {
      ...detachedNotWoken,
      callId: "det-2",
      woken: true,
    };
    const fgKeepRunnable: ContinuationSummary = {
      callId: "fg-keep-runnable",
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
    };
    const fgKeepWaiting: ContinuationSummary = {
      callId: "fg-keep",
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 10_000 },
    };
    expect(
      nextContinuationForStep([detachedNotWoken], {
        steered: true,
      }),
    ).toBeUndefined();
    expect(
      nextContinuationForStep([detachedNotWoken, fgKeepRunnable], {
        steerActions: { "fg-keep-runnable": "keep" },
        steered: true,
      }),
    ).toEqual({
      action: "resume",
      continuation: fgKeepRunnable,
    });
    expect(
      nextContinuationForStep([detachedNotWoken, detachedWoken, fgKeepWaiting], {
        steerActions: { "fg-keep": "keep" },
        steered: true,
      }),
    ).toEqual({
      action: "resume",
      continuation: detachedWoken,
    });
  });
});
