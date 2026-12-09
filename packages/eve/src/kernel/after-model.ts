export type AfterModelRetry = "length" | "missing_final_output";

export interface AfterModelDecisionInput {
  readonly calledFinalOutput: boolean;
  readonly endsTurn: boolean;
  readonly finishReason: string | undefined;
  readonly hasOutputSchema?: boolean;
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
      readonly retry?: AfterModelRetry;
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
  const retry =
    delivered || input.endsTurn
      ? undefined
      : input.finishReason === "length"
        ? "length"
        : input.hasOutputSchema === true
          ? "missing_final_output"
          : undefined;
  return { deliverFinalOutput: delivered, kind: "settle_turn", ...(retry && { retry }) };
}
