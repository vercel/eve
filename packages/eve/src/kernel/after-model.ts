export const MAX_LENGTH_CONTINUATIONS = 3;
export const MAX_MISSING_FINAL_OUTPUT_RETRIES = 2;

export type AfterModelRetry = "length" | "missing_final_output";

export interface AfterModelDecisionInput {
  readonly calledFinalOutput: boolean;
  readonly endsTurn: boolean;
  readonly finishReason: string | undefined;
  readonly hasOutputSchema?: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly hasSuspendedWork: boolean;
  readonly lastResponseRoleIsTool: boolean;
  readonly missingFinalOutputRetries?: number;
  readonly outcomeEndsResponse: boolean;
  readonly trailingLengthContinuations: number;
  readonly workingTaskIds: readonly string[];
}

export type AfterModelDecision =
  | { readonly kind: "suspend" }
  | {
      readonly kind: "continue";
      readonly rejectFinalOutput: boolean;
      readonly retry?: AfterModelRetry;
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
    return { kind: "continue", rejectFinalOutput };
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
    return { kind: "continue", rejectFinalOutput: false, retry: "length" };
  }
  if (
    !delivered &&
    !input.endsTurn &&
    input.hasOutputSchema === true &&
    input.finishReason !== "length" &&
    (input.missingFinalOutputRetries ?? 0) < MAX_MISSING_FINAL_OUTPUT_RETRIES
  ) {
    return { kind: "continue", rejectFinalOutput: false, retry: "missing_final_output" };
  }
  return { deliverFinalOutput: delivered, kind: "settle_turn" };
}
