import { describe, expect, it } from "vitest";

import { decideAfterModel, type AfterModelDecisionInput } from "#kernel/after-model.js";

function base(overrides: Partial<AfterModelDecisionInput> = {}): AfterModelDecisionInput {
  return {
    calledFinalOutput: false,
    endsTurn: false,
    finishReason: "stop",
    hasOutputSchema: false,
    hasQueuedTurnInput: false,
    lastResponseRoleIsTool: false,
    outcomeEndsResponse: false,
    workingTaskIds: [],
    ...overrides,
  };
}

describe("decideAfterModel", () => {
  it("continues when a tool result arrived without endsTurn, or queued input is waiting", () => {
    expect(decideAfterModel(base({ lastResponseRoleIsTool: true }))).toEqual({ kind: "continue" });
    expect(decideAfterModel(base({ hasQueuedTurnInput: true }))).toEqual({ kind: "continue" });
    expect(decideAfterModel(base({ endsTurn: true, lastResponseRoleIsTool: true }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
  });

  it("keeps looping past premature final output while background tasks are still working", () => {
    expect(
      decideAfterModel(
        base({ calledFinalOutput: true, lastResponseRoleIsTool: true, workingTaskIds: ["task-1"] }),
      ),
    ).toEqual({ kind: "continue" });
    expect(decideAfterModel(base({ workingTaskIds: ["task-1", "task-2"] }))).toEqual({
      kind: "hold_tasks",
      taskIds: ["task-1", "task-2"],
    });
  });

  it("hands length and missing-final-output retries to the harness when the turn would settle", () => {
    expect(decideAfterModel(base({ finishReason: "length" }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
      retry: "length",
    });
    expect(decideAfterModel(base({ hasOutputSchema: true }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
      retry: "missing_final_output",
    });
    expect(decideAfterModel(base({ endsTurn: true, hasOutputSchema: true }))).toEqual({
      deliverFinalOutput: false,
      kind: "settle_turn",
    });
    expect(decideAfterModel(base({ calledFinalOutput: true, hasOutputSchema: true }))).toEqual({
      deliverFinalOutput: true,
      kind: "settle_turn",
    });
  });
});
