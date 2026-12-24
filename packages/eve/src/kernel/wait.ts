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

export function parseInteractionExpiresAt(expiresAt: string | undefined): number | undefined {
  if (expiresAt === undefined) return undefined;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? ms : undefined;
}

export function earliestInteractionDeadline(
  tables: SessionTables,
  ownOpenRequestIds: ReadonlySet<string>,
  extraIds?: Iterable<string>,
): number | undefined {
  const admitted = new Set<string>();
  for (const response of Object.values(tables.responses)) {
    if (response.status === "admitted") admitted.add(response.interactionId);
  }
  const extra = extraIds === undefined ? undefined : new Set(extraIds);
  let earliest: number | undefined;
  for (const row of Object.values(tables.interactions)) {
    if (row.status !== "open" || admitted.has(row.interactionId)) continue;
    const owned =
      ownOpenRequestIds.has(row.interactionId) ||
      (row.origin === undefined &&
        (row.request.kind === "approval" || row.request.kind === "sign-in")) ||
      extra?.has(row.interactionId) === true;
    if (!owned) continue;
    const expiresAt = parseInteractionExpiresAt(row.request.expiresAt);
    if (expiresAt !== undefined && (earliest === undefined || expiresAt < earliest)) {
      earliest = expiresAt;
    }
  }
  return earliest;
}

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
  const interactionWakeAt = earliestInteractionDeadline(facts.tables, facts.ownOpenRequestIds);
  if (interactionWakeAt !== undefined && !(interactionWakeAt > now)) return { kind: "runnable" };
  const foreground = due.filter((entry) => entry.detached !== true);
  const reasons: WaitReason[] = [];
  if (foreground.length > 0) reasons.push("continuation");
  if (facts.ownOpenRequestIds.size > 0 || facts.hasOtherPersonWait) reasons.push("person");
  if (facts.taskCallIds.length > 0) reasons.push("tasks");
  const steers =
    facts.hasQueuedTurnInput &&
    foreground.every((entry) => {
      const policy = facts.steerActions?.[entry.callId] ?? entry.onSteer;
      return policy === "cancel" || policy === "background";
    }) &&
    !holdsMessages(facts.tables, facts.ownOpenRequestIds);
  if (reasons.length > 0 && !steers) {
    const contWakeAt = earliestWakeAt(due);
    const wakeAt =
      contWakeAt === undefined
        ? interactionWakeAt
        : interactionWakeAt === undefined
          ? contWakeAt
          : Math.min(contWakeAt, interactionWakeAt);
    return wakeAt === undefined
      ? { kind: "waiting", reasons }
      : { kind: "waiting", reasons, wakeAt };
  }
  return facts.activeTurnId === undefined && !facts.hasQueuedTurnInput
    ? { kind: "idle" }
    : { kind: "runnable" };
}
