import { describe, expect, it } from "vitest";

import {
  decideAfterModel,
  MAX_LENGTH_CONTINUATIONS,
  MAX_MISSING_FINAL_OUTPUT_RETRIES,
  type AfterModelDecisionInput,
} from "#kernel/after-model.js";

function base(overrides: Partial<AfterModelDecisionInput> = {}): AfterModelDecisionInput {
  return {
    calledFinalOutput: false,
    endsTurn: false,
    finishReason: "stop",
    hasOutputSchema: false,
    hasQueuedTurnInput: false,
    hasSuspendedWork: false,
    lastResponseRoleIsTool: false,
    missingFinalOutputRetries: 0,
    outcomeEndsResponse: false,
    trailingLengthContinuations: 0,
    workingTaskIds: [],
    ...overrides,
  };
}

describe("decideAfterModel", () => {
  it("suspends whenever approvals, workflows, tasks, programs, or sign-ins are pending", () => {
    expect(decideAfterModel(base({ hasSuspendedWork: true }))).toEqual({ kind: "suspend" });
  });

  it("continues when a tool result arrived without endsTurn, or queued input is waiting", () => {
    expect(decideAfterModel(base({ lastResponseRoleIsTool: true }))).toEqual({
      kind: "continue",
      rejectFinalOutput: false,
    });
    expect(decideAfterModel(base({ hasQueuedTurnInput: true }))).toEqual({
      kind: "continue",
      rejectFinalOutput: false,
    });
    expect(decideAfterModel(base({ endsTurn: true, lastResponseRoleIsTool: true }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
  });

  it("rejects premature final output while background tasks are still working", () => {
    expect(
      decideAfterModel(
        base({
          calledFinalOutput: true,
          lastResponseRoleIsTool: true,
          workingTaskIds: ["task-1"],
        }),
      ),
    ).toEqual({
      kind: "continue",
      rejectFinalOutput: true,
    });
  });

  it("holds on working tasks when no continuation condition applies", () => {
    expect(decideAfterModel(base({ workingTaskIds: ["task-1", "task-2"] }))).toEqual({
      kind: "hold_tasks",
      taskIds: ["task-1", "task-2"],
    });
  });

  it("appends a length-continuation retry up to MAX_LENGTH_CONTINUATIONS, then settles", () => {
    expect(
      decideAfterModel(
        base({ finishReason: "length", trailingLengthContinuations: MAX_LENGTH_CONTINUATIONS - 1 }),
      ),
    ).toEqual({
      kind: "continue",
      rejectFinalOutput: false,
      retry: "length",
    });
    expect(
      decideAfterModel(
        base({
          finishReason: "length",
          hasOutputSchema: true,
          trailingLengthContinuations: MAX_LENGTH_CONTINUATIONS,
        }),
      ),
    ).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
  });

  it("retries outputSchema turns in prose up to MAX_MISSING_FINAL_OUTPUT_RETRIES, then settles", () => {
    expect(
      decideAfterModel(
        base({
          hasOutputSchema: true,
          missingFinalOutputRetries: MAX_MISSING_FINAL_OUTPUT_RETRIES - 1,
        }),
      ),
    ).toEqual({
      kind: "continue",
      rejectFinalOutput: false,
      retry: "missing_final_output",
    });
    expect(
      decideAfterModel(
        base({
          hasOutputSchema: true,
          missingFinalOutputRetries: MAX_MISSING_FINAL_OUTPUT_RETRIES,
        }),
      ),
    ).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
    expect(decideAfterModel(base({ endsTurn: true, hasOutputSchema: true }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
  });

  it("settles and delivers final output when no tasks are working", () => {
    expect(decideAfterModel(base({ calledFinalOutput: true, hasOutputSchema: true }))).toEqual({
      deliverFinalOutput: true,
      kind: "settle_turn",
    });
  });
});
