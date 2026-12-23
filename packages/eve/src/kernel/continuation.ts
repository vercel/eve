import type { JsonValue } from "#shared/json.js";

export type ContinuationSteerPolicy = "cancel" | "keep" | "background";

export type DetachedTaskWaitingOn = "timer" | "hook" | "child" | "person";

export interface DetachedTaskAuthSnapshot {
  readonly current: JsonValue;
  readonly initiator: JsonValue;
  readonly steeredBy?: readonly JsonValue[];
}

export interface DetachedTaskMeta {
  readonly authSnapshot?: DetachedTaskAuthSnapshot;
  readonly holdsTurn: boolean;
  readonly keepTaskOpen?: true;
  readonly resumable?: true;
  readonly status?: "working" | "idle" | "cancelled";
  readonly taskId: string;
  readonly taskKind: "tool" | "agent";
  readonly toolName: string;
  readonly waitingOn?: DetachedTaskWaitingOn;
}

export interface ContinuationWakePayload {
  readonly callId?: string;
  readonly hookToken?: string;
  readonly payload?: JsonValue;
}

export type ContinuationWait =
  | { readonly wakeAt: number; readonly askIds?: never; readonly hookTokens?: never }
  | {
      readonly askIds: readonly [string, ...string[]];
      readonly hookTokens?: never;
      readonly wakeAt?: number;
    }
  | {
      readonly hookTokens: readonly [string, ...string[]];
      readonly askIds?: never;
      readonly wakeAt?: number;
    };

export interface ContinuationSummary {
  readonly callId: string;
  readonly canBackground?: boolean;
  readonly detached?: true;
  readonly kind: string;
  readonly version: number;
  readonly onSteer: ContinuationSteerPolicy;
  readonly startedAtMs?: number;
  readonly task?: DetachedTaskMeta;
  readonly waiting?: ContinuationWait;
  readonly woken?: true;
}

export interface ToolContinuation<
  TState extends JsonValue = JsonValue,
> extends ContinuationSummary {
  readonly state: TState;
}

export type ContinuationStepDecision =
  | { readonly action: "cancel"; readonly continuation: ContinuationSummary }
  | { readonly action: "detach"; readonly continuation: ContinuationSummary }
  | { readonly action: "resume"; readonly continuation: ContinuationSummary };

export function isRunnableContinuation(continuation: ContinuationSummary): boolean {
  return continuation.waiting === undefined;
}

export function hasRunnableContinuation(continuations: readonly ContinuationSummary[]): boolean {
  return continuations.some(isRunnableContinuation);
}

export function nextContinuationForStep(
  continuations: readonly ContinuationSummary[],
  options: {
    readonly steerActions?: Readonly<Record<string, ContinuationSteerPolicy>>;
    readonly steered: boolean;
  },
): ContinuationStepDecision | undefined {
  if (options.steered) {
    let firstCancel: ContinuationSummary | undefined;
    for (const continuation of continuations) {
      if (continuation.detached === true) continue;
      const policy = options.steerActions?.[continuation.callId] ?? continuation.onSteer;
      if (policy === "background") return { action: "detach", continuation };
      if (policy === "cancel" && firstCancel === undefined) firstCancel = continuation;
    }
    if (firstCancel !== undefined) return { action: "cancel", continuation: firstCancel };
    const woken = continuations.find(
      (c) => c.detached === true && c.woken === true && isRunnableContinuation(c),
    );
    if (woken !== undefined) return { action: "resume", continuation: woken };
    const fgRunnable = continuations.find((c) => c.detached !== true && isRunnableContinuation(c));
    if (fgRunnable !== undefined) return { action: "resume", continuation: fgRunnable };
    if (!continuations.some((c) => c.detached !== true)) return undefined;
    const detachedRunnable = continuations.find(
      (c) => c.detached === true && isRunnableContinuation(c),
    );
    return detachedRunnable === undefined
      ? undefined
      : { action: "resume", continuation: detachedRunnable };
  }
  const runnable =
    continuations.find((c) => c.detached === true && isRunnableContinuation(c)) ??
    continuations.find(isRunnableContinuation);
  return runnable === undefined ? undefined : { action: "resume", continuation: runnable };
}

export function continuationWakeAt({ waiting }: ContinuationSummary): number | undefined {
  return (waiting?.hookTokens?.length ?? 0) > 0 || (waiting?.askIds?.length ?? 0) > 0
    ? undefined
    : waiting?.wakeAt;
}

export function holdingDetachedTaskIds(
  continuations: readonly ContinuationSummary[] | undefined,
): readonly string[] {
  if (!continuations?.length) return [];
  const ids: string[] = [];
  for (const c of continuations) {
    if (
      c.detached === true &&
      c.task?.holdsTurn !== false &&
      c.task?.status !== "idle" &&
      c.task?.status !== "cancelled"
    ) {
      ids.push(c.task?.taskId ?? c.callId);
    }
  }
  return ids;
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
