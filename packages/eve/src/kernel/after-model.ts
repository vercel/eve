export interface AfterModelDecisionInput {
  readonly calledFinalOutput: boolean;
  readonly endsTurn: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly lastResponseRoleIsTool: boolean;
  readonly outcomeEndsResponse: boolean;
  readonly workingTaskIds: readonly string[];
}

export type AfterModelDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "hold_tasks"; readonly taskIds: readonly string[] }
  | {
      readonly kind: "settle_turn";
      readonly deliverFinalOutput: boolean;
    };

export function decideAfterModel(input: AfterModelDecisionInput): AfterModelDecision {
  const delivered = input.calledFinalOutput && input.workingTaskIds.length === 0;
  if (
    !delivered &&
    ((input.lastResponseRoleIsTool && !input.endsTurn) ||
      input.outcomeEndsResponse ||
      input.hasQueuedTurnInput)
  ) {
    return { kind: "continue" };
  }
  if (input.workingTaskIds.length > 0) {
    return { kind: "hold_tasks", taskIds: input.workingTaskIds };
  }
  return { deliverFinalOutput: delivered, kind: "settle_turn" };
}
