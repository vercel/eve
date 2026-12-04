import { describe, expect, it } from "vitest";

import {
  decideAfterModel,
  MAX_LENGTH_CONTINUATIONS,
  type AfterModelDecisionInput,
} from "#kernel/after-model.js";

function base(overrides: Partial<AfterModelDecisionInput> = {}): AfterModelDecisionInput {
  return {
    calledFinalOutput: false,
    endsTurn: false,
    finishReason: "stop",
    hasQueuedTurnInput: false,
    hasSuspendedWork: false,
    lastResponseRoleIsTool: false,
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
      appendLengthRetry: false,
      kind: "continue",
      rejectFinalOutput: false,
    });
    expect(decideAfterModel(base({ hasQueuedTurnInput: true }))).toEqual({
      appendLengthRetry: false,
      kind: "continue",
      rejectFinalOutput: false,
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
      appendLengthRetry: false,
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
      appendLengthRetry: true,
      kind: "continue",
      rejectFinalOutput: false,
    });
    expect(
      decideAfterModel(
        base({ finishReason: "length", trailingLengthContinuations: MAX_LENGTH_CONTINUATIONS }),
      ),
    ).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
  });

  it("settles and delivers final output when no tasks are working", () => {
    expect(decideAfterModel(base({ calledFinalOutput: true }))).toEqual({
      deliverFinalOutput: true,
      kind: "settle_turn",
    });
  });
});
