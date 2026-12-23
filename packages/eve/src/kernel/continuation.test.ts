import { describe, expect, it } from "vitest";

import {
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
});
