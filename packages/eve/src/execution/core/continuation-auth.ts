import { detachedOwnerOfCall, type SessionView } from "#harness/session-machine/view.js";
import type { DetachedTaskAuthSnapshot, ToolContinuation } from "#kernel/continuation.js";
import { taintSteeredBy } from "#kernel/principal.js";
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
