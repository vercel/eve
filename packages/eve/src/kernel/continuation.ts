import type { JsonValue } from "#shared/json.js";

export type ContinuationSteerPolicy = "cancel" | "keep";

export type ContinuationWait =
  | { readonly wakeAt: number; readonly hookTokens?: never }
  | { readonly hookTokens: readonly [string, ...string[]]; readonly wakeAt?: never };

export interface ContinuationSummary {
  readonly callId: string;
  readonly detached?: true;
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
  const cancellable = options.steered
    ? continuations.find((c) => c.detached !== true && c.onSteer === "cancel")
    : undefined;
  if (cancellable !== undefined) return { action: "cancel", continuation: cancellable };
  const runnable =
    continuations.find((c) => c.detached === true && isRunnableContinuation(c)) ??
    continuations.find(isRunnableContinuation);
  return runnable === undefined ? undefined : { action: "resume", continuation: runnable };
}

export function continuationWakeAt({ waiting }: ContinuationSummary): number | undefined {
  return (waiting?.hookTokens?.length ?? 0) > 0 ? undefined : waiting?.wakeAt;
}

export function earliestWakeAt(continuations: readonly ContinuationSummary[]): number | undefined {
  let earliest: number | undefined;
  for (const continuation of continuations) {
    const wakeAt = continuationWakeAt(continuation);
    if (wakeAt !== undefined && (earliest === undefined || wakeAt < earliest)) {
      earliest = wakeAt;
    }
  }
  return earliest;
}
