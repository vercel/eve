import type { JsonValue } from "#shared/json.js";

export type ContinuationSteerPolicy = "cancel" | "keep";

export interface ContinuationWait {
  readonly wakeAt?: number;
  readonly hookTokens?: readonly string[];
}

export interface ContinuationSummary {
  readonly callId: string;
  readonly kind: string;
  readonly version: number;
  readonly onSteer: ContinuationSteerPolicy;
  readonly waiting?: ContinuationWait;
}

export interface ToolContinuation<
  TState extends JsonValue = JsonValue,
> extends ContinuationSummary {
  readonly state: TState;
}

export type ContinuationStepDecision =
  | { readonly action: "cancel"; readonly continuation: ContinuationSummary }
  | { readonly action: "resume"; readonly continuation: ContinuationSummary };

export function isRunnableContinuation(continuation: ContinuationSummary): boolean {
  return continuation.waiting === undefined;
}

export function hasRunnableContinuation(continuations: readonly ContinuationSummary[]): boolean {
  return continuations.some(isRunnableContinuation);
}

export function nextContinuationForStep(
  continuations: readonly ContinuationSummary[],
  options: { readonly steered: boolean },
): ContinuationStepDecision | undefined {
  if (options.steered) {
    const cancellable = continuations.find((c) => c.onSteer === "cancel");
    return cancellable === undefined ? undefined : { action: "cancel", continuation: cancellable };
  }
  const runnable = continuations.find(isRunnableContinuation);
  return runnable === undefined ? undefined : { action: "resume", continuation: runnable };
}

export function earliestWakeAt(continuations: readonly ContinuationSummary[]): number | undefined {
  let earliest: number | undefined;
  for (const continuation of continuations) {
    const wakeAt = continuation.waiting?.wakeAt;
    if (wakeAt !== undefined && (earliest === undefined || wakeAt < earliest)) {
      earliest = wakeAt;
    }
  }
  return earliest;
}
