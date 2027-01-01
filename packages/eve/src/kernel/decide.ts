import {
  earliestWakeAt,
  hasRunnableContinuation,
  nextContinuationForStep,
  type ContinuationSteerPolicy,
  type ContinuationSummary,
} from "#kernel/continuation.js";

export interface KernelSnapshot {
  readonly activeTurnId: string | undefined;
  readonly awaitsProviderToolResult: boolean;
  readonly blocked: boolean;
  readonly continuations: readonly ContinuationSummary[];
  readonly endingStepCommitted: boolean;
  readonly hasQueuedClientContext: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly queuedMessagePresent: boolean;
  readonly steerActions?: Readonly<Record<string, ContinuationSteerPolicy>>;
  readonly workingTaskIds: readonly string[];
}

export type NextEffect =
  | {
      readonly kind: "cancel_continuation";
      readonly callId: string;
      readonly continuationKind: string;
    }
  | {
      readonly kind: "detach_continuation";
      readonly callId: string;
      readonly continuationKind: string;
    }
  | {
      readonly kind: "resume_continuation";
      readonly callId: string;
      readonly continuationKind: string;
      readonly requeueTurnInput: boolean;
    }
  | { readonly kind: "call_model"; readonly takeQueuedClientContext: boolean }
  | { readonly kind: "settle_turn" }
  | { readonly kind: "park"; readonly wakeAt?: number }
  | { readonly kind: "yield_queued" }
  | { readonly kind: "hold"; readonly taskIds: readonly string[] };

export function queueTurnInputFirst(
  snapshot: KernelSnapshot,
  decided: { readonly approvedCount: number; readonly settledApprovals: boolean },
): boolean {
  return (
    decided.approvedCount > 0 ||
    decided.settledApprovals ||
    (snapshot.awaitsProviderToolResult && snapshot.activeTurnId !== undefined)
  );
}

export function parksBeforeTurn(snapshot: KernelSnapshot, approvedCount: number): boolean {
  return (
    approvedCount === 0 && !hasRunnableContinuation(snapshot.continuations) && snapshot.blocked
  );
}

export function decideNext(
  snapshot: KernelSnapshot,
  step: { readonly hasTurnMessages: boolean; readonly runtimeEndsTurn: boolean },
): NextEffect {
  const steered = step.hasTurnMessages || snapshot.queuedMessagePresent;
  const continuationStep = nextContinuationForStep(snapshot.continuations, {
    steerActions: snapshot.steerActions,
    steered,
  });
  if (continuationStep !== undefined) {
    const { callId, kind } = continuationStep.continuation;
    if (continuationStep.action === "cancel") {
      return { callId, continuationKind: kind, kind: "cancel_continuation" };
    }
    if (continuationStep.action === "detach") {
      return { callId, continuationKind: kind, kind: "detach_continuation" };
    }
    return {
      callId,
      continuationKind: kind,
      kind: "resume_continuation",
      requeueTurnInput: step.hasTurnMessages,
    };
  }
  if (snapshot.blocked) return { kind: "park", wakeAt: earliestWakeAt(snapshot.continuations) };
  if (snapshot.hasQueuedTurnInput && !snapshot.awaitsProviderToolResult) {
    return { kind: "yield_queued" };
  }
  const endsTurn = step.runtimeEndsTurn || snapshot.endingStepCommitted;
  if (endsTurn && !step.hasTurnMessages && !snapshot.hasQueuedTurnInput) {
    return snapshot.workingTaskIds.length > 0
      ? { kind: "hold", taskIds: snapshot.workingTaskIds }
      : { kind: "settle_turn" };
  }
  return {
    kind: "call_model",
    takeQueuedClientContext:
      snapshot.hasQueuedClientContext &&
      !(snapshot.awaitsProviderToolResult && snapshot.hasQueuedTurnInput),
  };
}
