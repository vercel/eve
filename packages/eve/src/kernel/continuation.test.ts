import { describe, expect, it } from "vitest";

import {
  earliestWakeAt,
  hasRunnableContinuation,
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
    expect(earliestWakeAt([codeMode])).toBeUndefined();
    expect(earliestWakeAt([waitingTool, laterWait, earlierWait, codeMode])).toBe(1_000);
  });
});
