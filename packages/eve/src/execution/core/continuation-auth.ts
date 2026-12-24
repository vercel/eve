import {
  detachedOwnerOfCall,
  type Batch,
  type SessionView,
} from "#harness/session-machine/view.js";
import type { DetachedTaskAuthSnapshot, ToolContinuation } from "#kernel/continuation.js";
import { taintSteeredBy } from "#kernel/principal.js";
import type { InteractionSubject } from "#protocol/session-events/families/interaction.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export function isAuthContext(value: unknown): value is SessionAuthContext {
  return (
    isObject(value) &&
    isObject(value.attributes) &&
    typeof value.authenticator === "string" &&
    typeof value.principalId === "string" &&
    typeof value.principalType === "string"
  );
}

export function readAuthContexts(
  values: readonly JsonValue[] | undefined,
): readonly SessionAuthContext[] {
  const out: SessionAuthContext[] = [];
  for (const item of values ?? []) {
    if (isAuthContext(item)) out.push(item);
  }
  return out;
}

export function authContextToJson(auth: SessionAuthContext): JsonObject {
  const attributes: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(auth.attributes)) {
    attributes[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    attributes,
    authenticator: auth.authenticator,
    ...(auth.issuer !== undefined && { issuer: auth.issuer }),
    principalId: auth.principalId,
    principalType: auth.principalType,
    ...(auth.subject !== undefined && { subject: auth.subject }),
  };
}

function readSnapshotRecord(value: JsonObject | undefined): DetachedTaskAuthSnapshot | undefined {
  if (!isObject(value) || !("current" in value) || !("initiator" in value)) return undefined;
  return {
    current: value.current ?? null,
    initiator: value.initiator ?? null,
    ...(Array.isArray(value.steeredBy) && { steeredBy: value.steeredBy }),
  };
}

function taintSnapshot(
  prevSnapshot: DetachedTaskAuthSnapshot,
  responder: SessionAuthContext,
):
  | {
      readonly nextSnapshot: DetachedTaskAuthSnapshot;
      readonly nextSteered: readonly SessionAuthContext[];
    }
  | undefined {
  const prevSteered = readAuthContexts(prevSnapshot.steeredBy);
  const caller = isAuthContext(prevSnapshot.current) ? prevSnapshot.current : null;
  const nextSteered = taintSteeredBy(prevSteered, caller, responder);
  if (nextSteered === prevSteered) return undefined;
  return {
    nextSnapshot: {
      ...prevSnapshot,
      steeredBy: nextSteered.map(authContextToJson),
    },
    nextSteered,
  };
}

export interface ContinuationAuthTaintResult {
  readonly detachedOwner?: ToolContinuation;
  readonly nextSteered?: readonly SessionAuthContext[];
  readonly updates: readonly ToolContinuation[];
}

export function taintContinuationsForQuestionResponder(
  turn: SessionView["turn"],
  targetCallIds: readonly string[],
  responder: SessionAuthContext | null | undefined,
): ContinuationAuthTaintResult {
  if (responder === undefined || responder === null || targetCallIds.length === 0) {
    return { updates: [] };
  }
  const updates = new Map<string, ToolContinuation>();
  const detachedByCall = detachedOwnerOfCall(turn);
  let detachedOwner: ToolContinuation | undefined;
  let detachedNextSteered: readonly SessionAuthContext[] | undefined;

  for (const targetId of targetCallIds) {
    const directDetached = (turn.detached ?? []).find(
      (entry) => entry.callId === targetId || entry.task?.taskId === targetId,
    );
    const owner = directDetached ?? detachedByCall.get(targetId);
    if (owner !== undefined) {
      const live = updates.get(owner.callId) ?? owner;
      if (live.task?.authSnapshot !== undefined) {
        const tainted = taintSnapshot(live.task.authSnapshot, responder);
        if (tainted !== undefined) {
          const nextOwner: ToolContinuation = {
            ...live,
            task: {
              ...live.task,
              authSnapshot: tainted.nextSnapshot,
            },
          };
          updates.set(nextOwner.callId, nextOwner);
          detachedOwner = nextOwner;
          detachedNextSteered = tainted.nextSteered;
        }
      }
      continue;
    }

    const visited = new Set<string>();
    let curId: string | undefined = targetId;
    while (curId !== undefined && !visited.has(curId)) {
      visited.add(curId);
      const batch = turn.batches.find((b) => Object.hasOwn(b.work, curId!));
      if (batch === undefined) break;
      const work = batch.work[curId];
      if (work?.phase.kind === "running_driver") {
        const existing = updates.get(curId);
        const driver = existing ?? { callId: curId, ...work.phase.driver };
        if (isObject(driver.state) && isObject(driver.state.authSnapshot)) {
          const prevSnapshot = readSnapshotRecord(driver.state.authSnapshot as JsonObject);
          if (prevSnapshot !== undefined) {
            const tainted = taintSnapshot(prevSnapshot, responder);
            if (tainted !== undefined) {
              const nextState: JsonObject = {
                ...(driver.state as JsonObject),
                authSnapshot: {
                  current: tainted.nextSnapshot.current,
                  initiator: tainted.nextSnapshot.initiator,
                  ...(tainted.nextSnapshot.steeredBy !== undefined && {
                    steeredBy: [...tainted.nextSnapshot.steeredBy],
                  }),
                },
              };
              updates.set(curId, { ...driver, state: nextState });
            }
          }
        }
      }
      curId = batch.owner;
    }
  }

  return {
    ...(detachedOwner !== undefined && { detachedOwner }),
    ...(detachedNextSteered !== undefined && { nextSteered: detachedNextSteered }),
    updates: [...updates.values()],
  };
}

export const MISSING_DETACHED_OWNER_AUTH_REASON =
  "Interaction cannot be authorized because its owning detached task has no authentication snapshot.";

export type InteractionOwnerAuthResolution =
  | { readonly auth: SessionAuthContext; readonly kind: "resolved" }
  | { readonly kind: "missing-detached-auth" }
  | { readonly kind: "foreground" };

export function collectInteractionOwnerTargetIds(input: {
  readonly batchOwner?: string;
  readonly interaction?: {
    readonly origin?: unknown;
    readonly subject?: InteractionSubject;
  };
  readonly routeRunId?: string;
  readonly turn: Pick<SessionView["turn"], "batches" | "detached">;
}): readonly string[] {
  const targetIds: string[] = [];
  const { batchOwner, interaction, routeRunId, turn } = input;
  if (isObject(interaction?.origin)) {
    if (typeof interaction.origin.callId === "string") targetIds.push(interaction.origin.callId);
    if (typeof interaction.origin.taskId === "string") targetIds.push(interaction.origin.taskId);
  }
  if (interaction?.subject !== undefined) {
    if ("callId" in interaction.subject) targetIds.push(interaction.subject.callId);
    if ("taskId" in interaction.subject) targetIds.push(interaction.subject.taskId);
  }
  if (batchOwner !== undefined) targetIds.push(batchOwner);
  if (routeRunId !== undefined) {
    for (const entry of turn.detached ?? []) {
      if (isObject(entry.state) && entry.state.runId === routeRunId) {
        targetIds.push(entry.callId);
        if (entry.task?.taskId !== undefined) targetIds.push(entry.task.taskId);
      }
    }
    for (const batch of turn.batches) {
      for (const [workCallId, work] of Object.entries(batch.work)) {
        if (
          work.phase.kind === "running_driver" &&
          isObject(work.phase.driver.state) &&
          work.phase.driver.state.runId === routeRunId
        ) {
          targetIds.push(workCallId);
        }
      }
    }
  }
  return targetIds;
}

function authFromSnapshot(
  snapshot: DetachedTaskAuthSnapshot | undefined,
): SessionAuthContext | undefined {
  if (snapshot === undefined) return undefined;
  if (isAuthContext(snapshot.initiator)) return snapshot.initiator;
  if (isAuthContext(snapshot.current)) return snapshot.current;
  return undefined;
}

export function resolveInteractionOwnerAuth(input: {
  readonly batch?: Pick<Batch, "owner" | "requester">;
  readonly interaction?: {
    readonly origin?: unknown;
    readonly subject?: InteractionSubject;
  };
  readonly routeRunId?: string;
  readonly turn: Pick<SessionView["turn"], "batches" | "detached">;
}): InteractionOwnerAuthResolution {
  const { batch, interaction, routeRunId, turn } = input;
  const targetIds = collectInteractionOwnerTargetIds({
    ...(batch?.owner !== undefined && { batchOwner: batch.owner }),
    ...(interaction !== undefined && { interaction }),
    ...(routeRunId !== undefined && { routeRunId }),
    turn,
  });

  if (targetIds.length > 0) {
    const detachedByCall = detachedOwnerOfCall(turn);
    for (const targetId of targetIds) {
      const directDetached = (turn.detached ?? []).find(
        (entry) => entry.callId === targetId || entry.task?.taskId === targetId,
      );
      const owner = directDetached ?? detachedByCall.get(targetId);
      if (owner !== undefined) {
        const snapshot =
          owner.task?.authSnapshot ??
          (isObject(owner.state) && isObject(owner.state.authSnapshot)
            ? readSnapshotRecord(owner.state.authSnapshot as JsonObject)
            : undefined);
        const auth = authFromSnapshot(snapshot);
        return auth !== undefined ? { auth, kind: "resolved" } : { kind: "missing-detached-auth" };
      }
    }

    for (const targetId of targetIds) {
      const visited = new Set<string>();
      let curId: string | undefined = targetId;
      while (curId !== undefined && !visited.has(curId)) {
        visited.add(curId);
        const ownerBatch = turn.batches.find((b) => Object.hasOwn(b.work, curId!));
        if (ownerBatch === undefined) break;
        const work = ownerBatch.work[curId];
        if (
          work?.phase.kind === "running_driver" &&
          isObject(work.phase.driver.state) &&
          isObject(work.phase.driver.state.authSnapshot)
        ) {
          const auth = authFromSnapshot(
            readSnapshotRecord(work.phase.driver.state.authSnapshot as JsonObject),
          );
          if (auth !== undefined) return { auth, kind: "resolved" };
        }
        if (ownerBatch.requester !== undefined && ownerBatch.requester !== null) {
          return { auth: ownerBatch.requester, kind: "resolved" };
        }
        curId = ownerBatch.owner;
      }
    }
  }

  if (batch?.requester !== undefined && batch.requester !== null) {
    return { auth: batch.requester, kind: "resolved" };
  }
  return { kind: "foreground" };
}
