import { describe, expect, it } from "vitest";

import { decideAfterModel, type AfterModelDecisionInput } from "#kernel/after-model.js";

function base(overrides: Partial<AfterModelDecisionInput> = {}): AfterModelDecisionInput {
  return {
    endsTurn: false,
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
      kind: "settle_turn",
    });
  });

  it("holds for working background tasks when not continuing", () => {
    expect(
      decideAfterModel(base({ lastResponseRoleIsTool: true, workingTaskIds: ["task-1"] })),
    ).toEqual({ kind: "continue" });
    expect(decideAfterModel(base({ workingTaskIds: ["task-1", "task-2"] }))).toEqual({
      kind: "hold_tasks",
      taskIds: ["task-1", "task-2"],
    });
  });

  it("settles the turn when idle", () => {
    expect(decideAfterModel(base())).toEqual({
      kind: "settle_turn",
    });
  });
});
