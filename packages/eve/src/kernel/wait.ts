import {
  continuationWakeAt,
  earliestWakeAt,
  isRunnableContinuation,
  type ContinuationSteerPolicy,
  type ContinuationSummary,
} from "#kernel/continuation.js";
import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";

export interface WaitFacts {
  readonly activeTurnId: string | undefined;
  readonly hasQueuedSteeringInput?: boolean;
  readonly hasQueuedTurnInput: boolean;
  readonly hasOtherPersonWait: boolean;
  readonly ownOpenRequestIds: ReadonlySet<string>;
  readonly steerActions?: Readonly<Record<string, ContinuationSteerPolicy>>;
  readonly taskCallIds: readonly string[];
  readonly tables: SessionTables;
}

export type WaitReason = "continuation" | "person" | "tasks";

export type SessionWait =
  | { readonly kind: "runnable"; readonly continuation?: ContinuationSummary }
  | { readonly kind: "waiting"; readonly reasons: readonly WaitReason[]; readonly wakeAt?: number }
  | { readonly kind: "idle" };

export function dueContinuations(
  continuations: readonly ContinuationSummary[],
  now: number,
): readonly ContinuationSummary[] {
  return continuations.map((continuation) => {
    const wakeAt = continuationWakeAt(continuation);
    const { waiting: _waiting, ...runnable } = continuation;
    return wakeAt !== undefined && !(wakeAt > now) ? runnable : continuation;
  });
}

function holdsMessages(tables: SessionTables, ownOpenRequestIds: ReadonlySet<string>): boolean {
  for (const interactionId of ownOpenRequestIds) {
    if (tables.interactions[interactionId]?.request.kind === "budget") return true;
  }
  return false;
}

export function sessionWait(
  facts: WaitFacts,
  now: number,
  continuations: readonly ContinuationSummary[],
): SessionWait {
  const due = dueContinuations(continuations, now);
  const continuation = due.find(isRunnableContinuation);
  if (continuation !== undefined) return { kind: "runnable", continuation };
  const foreground = due.filter((entry) => entry.detached !== true);
  const reasons: WaitReason[] = [];
  if (foreground.length > 0) reasons.push("continuation");
  if (facts.ownOpenRequestIds.size > 0 || facts.hasOtherPersonWait) reasons.push("person");
  if (facts.taskCallIds.length > 0) reasons.push("tasks");
  const steers =
    facts.hasQueuedTurnInput &&
    (facts.hasQueuedSteeringInput ?? true) &&
    foreground.every((entry) => {
      const policy = facts.steerActions?.[entry.callId] ?? entry.onSteer;
      return policy === "cancel" || policy === "background";
    }) &&
    !holdsMessages(facts.tables, facts.ownOpenRequestIds);
  if (reasons.length > 0 && !steers) {
    const wakeAt = earliestWakeAt(due);
    return wakeAt === undefined
      ? { kind: "waiting", reasons }
      : { kind: "waiting", reasons, wakeAt };
  }
  return facts.activeTurnId === undefined && !facts.hasQueuedTurnInput
    ? { kind: "idle" }
    : { kind: "runnable" };
}
