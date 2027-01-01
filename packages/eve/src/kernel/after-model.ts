export interface AfterModelDecisionInput {
  readonly endsTurn: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly lastResponseRoleIsTool: boolean;
  readonly outcomeEndsResponse: boolean;
  readonly workingTaskIds: readonly string[];
}

export type AfterModelDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "hold_tasks"; readonly taskIds: readonly string[] }
  | { readonly kind: "settle_turn" };

export function decideAfterModel(input: AfterModelDecisionInput): AfterModelDecision {
  if (
    (input.lastResponseRoleIsTool && !input.endsTurn) ||
    input.outcomeEndsResponse ||
    input.hasQueuedTurnInput
  ) {
    return { kind: "continue" };
  }
  if (input.workingTaskIds.length > 0) {
    return { kind: "hold_tasks", taskIds: input.workingTaskIds };
  }
  return { kind: "settle_turn" };
}
