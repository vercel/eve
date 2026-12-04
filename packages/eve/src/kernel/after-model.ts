export const MAX_LENGTH_CONTINUATIONS = 3;

export interface AfterModelDecisionInput {
  readonly calledFinalOutput: boolean;
  readonly endsTurn: boolean;
  readonly finishReason: string | undefined;
  readonly hasQueuedTurnInput: boolean;
  readonly hasSuspendedWork: boolean;
  readonly lastResponseRoleIsTool: boolean;
  readonly outcomeEndsResponse: boolean;
  readonly trailingLengthContinuations: number;
  readonly workingTaskIds: readonly string[];
}

export type AfterModelDecision =
  | { readonly kind: "suspend" }
  | {
      readonly kind: "continue";
      readonly appendLengthRetry: boolean;
      readonly rejectFinalOutput: boolean;
    }
  | { readonly kind: "hold_tasks"; readonly taskIds: readonly string[] }
  | { readonly kind: "settle_turn"; readonly deliverFinalOutput: boolean };

export function decideAfterModel(input: AfterModelDecisionInput): AfterModelDecision {
  if (input.hasSuspendedWork) return { kind: "suspend" };
  const rejectFinalOutput = input.calledFinalOutput && input.workingTaskIds.length > 0;
  const delivered = input.calledFinalOutput && !rejectFinalOutput;
  const continueLoop =
    !delivered &&
    ((input.lastResponseRoleIsTool && !input.endsTurn) ||
      input.outcomeEndsResponse ||
      input.hasQueuedTurnInput);
  if (continueLoop) {
    return { appendLengthRetry: false, kind: "continue", rejectFinalOutput };
  }
  if (input.workingTaskIds.length > 0) {
    return { kind: "hold_tasks", taskIds: input.workingTaskIds };
  }
  if (
    !delivered &&
    !input.endsTurn &&
    input.finishReason === "length" &&
    input.trailingLengthContinuations < MAX_LENGTH_CONTINUATIONS
  ) {
    return { appendLengthRetry: true, kind: "continue", rejectFinalOutput: false };
  }
  return { deliverFinalOutput: delivered, kind: "settle_turn" };
}
