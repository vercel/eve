import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { CoreControl, CoreSnapshot, CoreStop } from "#execution/core/core-step.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput, SettledTurn, StepOutcome } from "#harness/types.js";
import type { PrincipalAuth } from "#kernel/principal.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { UserPart } from "#protocol/session-events/envelope.js";
import { activeTurnIdOf, latestTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import type { PendingContinuationDelivery } from "#shared/continuation.js";
import type { MessageContent } from "#shared/message-content.js";
import { definedFields } from "#shared/objects.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { ActorDeliverResult } from "./fenced-actor.js";
import {
  activeTurnOf,
  cancelMatchesTurn,
  canAdmitDuringActiveTurn,
  deliveryIdOf,
  deriveSessionStatus,
  hasActiveCancel,
  hasTurnPayload,
  hasAdmittablePendingInput,
  projectChannelBinding,
  toPendingDelivery,
  type ChannelDeliveryMeta,
  type PendingDelivery,
  splitSessionContext,
  type SessionRecord,
  unknownSessionRecordFields,
} from "./session-record.js";

export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_MAX_STEPS_PER_SLICE = 1;
export const DEFAULT_MAX_STEPS_PER_TURN = 500;
export const DELIVERED_ID_LIMIT = 256;
const DELETED_USER_STATE_KEYS_STATE_KEY = "eve.runtime.deletedUserStateKeys";

export type ActorOutcome = Pick<
  ActorDeliverResult,
  "cancelled" | "deliveryId" | "exit" | "handover" | "settledTurn"
>;

export interface ActorWaiter<TResult extends ActorDeliverResult = ActorDeliverResult> {
  fence?: number;
  readonly resolve: (result: TResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

export interface ActorControlRequest<TResult extends ActorDeliverResult = ActorDeliverResult> {
  readonly control: CoreControl;
  readonly resolve: (result: TResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

export type CancelIntent =
  | { readonly kind: "none" }
  | { readonly kind: "any" }
  | { readonly kind: "turn"; readonly turnId: string };

export const NO_CANCEL: CancelIntent = { kind: "none" };
export const CANCEL_ANY: CancelIntent = { kind: "any" };

export function cancelIntentOf(cancel: boolean | string | undefined): CancelIntent {
  if (cancel === true) return CANCEL_ANY;
  if (typeof cancel === "string" && cancel.length > 0) return { kind: "turn", turnId: cancel };
  return NO_CANCEL;
}

export function cancelIntentMatchesTurn(intent: CancelIntent, turnId: string | undefined): boolean {
  return cancelMatchesTurn(
    intent.kind === "none" ? undefined : intent.kind === "any" ? true : intent.turnId,
    turnId,
  );
}

export interface BaseLocalSession<TResult extends ActorDeliverResult = ActorDeliverResult> {
  activeTurnAuth?: PrincipalAuth | null;
  activeTurnId?: string;
  claims: number;
  driving: number;
  fence?: number;
  cancelling: CancelIntent;
  slice?: AbortController;
  steering?: AbortController;
  readonly controls: ActorControlRequest<TResult>[];
  readonly waiters: Map<string, Set<ActorWaiter<TResult>>>;
}

export interface ActorDriveState<
  TRecord extends SessionRecord = SessionRecord,
  TResult extends ActorDeliverResult = ActorDeliverResult,
  TLocal extends BaseLocalSession<TResult> = BaseLocalSession<TResult>,
> {
  readonly fence: number;
  readonly local: TLocal;
  readonly takenIds: Set<string>;
  readonly turnOf: Map<string, string>;
  readonly settledOf: Map<string, ActorOutcome>;
  record: TRecord;
  knownInputs: ReadonlySet<string | undefined>;
  taken?: PendingDelivery;
  activeControl?: ActorControlRequest<TResult>;
}

export interface ActorSlicePlan {
  readonly control: CoreControl | undefined;
  readonly steps: number;
  readonly stop: CoreStop | undefined;
  readonly takenId: string | undefined;
  readonly turnId: string | undefined;
}

export const isSessionEnded = (record: Pick<SessionRecord, "state"> | undefined): boolean =>
  record?.state !== undefined && storedProjection(record.state).view.session.status === "ended";

export const textPartsOf = (message: HarnessStepInput["message"]): UserPart[] =>
  typeof message === "string"
    ? [{ kind: "text", text: message }]
    : Array.isArray(message)
      ? message.flatMap((part) =>
          part.type === "text" ? [{ kind: "text" as const, text: part.text }] : [],
        )
      : [];

function continuationToStepInput(
  continuation: PendingContinuationDelivery,
): PendingDelivery | undefined {
  if (continuation.payloads.length === 0) return undefined;
  const rawMessages = continuation.payloads
    .map((payload) => payload.message)
    .filter((message): message is MessageContent => message !== undefined);
  let message: MessageContent | undefined;
  if (rawMessages.length === 1) {
    message = rawMessages[0];
  } else if (rawMessages.length > 1) {
    const parts: Exclude<MessageContent, string>[number][] = [];
    for (const item of rawMessages) {
      if (typeof item === "string") parts.push({ text: item, type: "text" });
      else parts.push(...item);
    }
    message = parts;
  }
  const contexts = continuation.payloads.flatMap((payload) => payload.context ?? []);
  if (message === undefined && contexts.length === 0) return undefined;
  const deliveryId =
    continuation.idempotencyKey ??
    continuation.deliveryMetadata?.[0]?.deliveryId ??
    `continue_${crypto.randomUUID()}`;
  const auth: SessionAuthContext | null =
    continuation.auth ??
    continuation.payloads.find((payload) => payload.auth !== undefined)?.auth ??
    null;
  const principal =
    auth === null
      ? undefined
      : {
          authenticator: auth.authenticator,
          id: auth.principalId,
          type: auth.principalType,
        };
  const parts = textPartsOf(message);
  const deliveries =
    continuation.deliveryMetadata !== undefined && continuation.deliveryMetadata.length > 0
      ? continuation.deliveryMetadata.map((meta, index) => ({
          deliveryId: meta.deliveryId ?? (index === 0 ? deliveryId : `${deliveryId}_${index}`),
          parts: index === 0 ? parts : [],
          ...(principal !== undefined && { principal }),
          ...(meta.channelKind !== undefined && {
            source: {
              channel: meta.channelKind,
              ...(meta.channelName !== undefined && { channelName: meta.channelName }),
              ...(meta.hook !== undefined && { hook: meta.hook }),
            },
          }),
        }))
      : [
          {
            deliveryId,
            parts,
            ...(principal !== undefined && { principal }),
          },
        ];
  return definedFields({
    auth,
    context: contexts.length ? contexts : undefined,
    deliveries,
    deliveryId,
    message,
    principalPolicy: continuation.principalPolicy,
    steeredBy: continuation.steeredBy,
    turnPolicy: continuation.turnPolicy,
  });
}

export { resolveServingCodeRevision as resolveProcessCodeRevision } from "#shared/code-revision.js";

export function addressDeliveryInput(
  input: HarnessStepInput,
  channelMeta?: ChannelDeliveryMeta,
  observedRevision?: string,
) {
  const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
  const base = toPendingDelivery(input);
  const addressed: PendingDelivery = {
    ...(base.deliveries !== undefined && base.deliveries.length > 0
      ? base
      : { ...base, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }),
    ...(channelMeta !== undefined && { channelMeta }),
    ...(observedRevision !== undefined && { observedRevision }),
    deliveryId,
  };
  return { addressed, deliveryId };
}

export const attachDeliveryIdOnError =
  (deliveryId: string) =>
  (error: unknown): never => {
    if (error instanceof Error && !("deliveryId" in error)) Object.assign(error, { deliveryId });
    throw error;
  };

export function buildActorReport(
  record: SessionRecord,
  queuedOnly: boolean,
  nowMs: number,
  outcome?: ActorOutcome,
): ActorDeliverResult {
  const openInteractionIds = openInteractions(storedProjection(record.state).view).map(
    (request) => request.interactionId,
  );
  return {
    ...outcome,
    fence: record.fence,
    openInteractionIds,
    queuedOnly,
    sessionId: record.sessionId,
    status: deriveSessionStatus(record, openInteractionIds.length, nowMs),
    ...(record.wakeAt !== undefined && { wakeAt: record.wakeAt }),
  };
}

export const reportUnacquiredClaim = (
  claim: { readonly record: SessionRecord; readonly ended?: true; readonly queued?: true },
  nowMs: number,
): ActorDeliverResult =>
  buildActorReport(
    claim.record,
    claim.queued === true,
    nowMs,
    claim.ended === true ? { exit: { kind: "ended", output: undefined } } : undefined,
  );

export function assertContinuationDrivers(
  sessionId: string,
  state: SessionRecord["state"],
  continuations: readonly ContinuationDriver[] | undefined,
): void {
  const missing = (sessionView(storedProjection(state), state).turn.continuations ?? []).find(
    ({ kind }) => continuations?.some((driver) => driver.kind === kind) !== true,
  );
  if (missing !== undefined) {
    throw new Error(
      `Session "${sessionId}" has a pending durable call "${missing.callId}" of kind "${missing.kind}", but this runtime registers no continuation driver for it. Wake the session from a runtime that registers that driver.`,
    );
  }
}

export function takeWaiters<TResult extends ActorDeliverResult>(
  local: BaseLocalSession<TResult>,
  id: string,
  fence: number,
): ActorWaiter<TResult>[] {
  const waiters = local.waiters.get(id);
  if (waiters === undefined) return [];
  const matching = [...waiters].filter((waiter) => waiter.fence === fence);
  for (const waiter of matching) waiters.delete(waiter);
  if (waiters.size === 0) local.waiters.delete(id);
  return matching;
}

export function createLocalSessionRegistry<TLocal extends BaseLocalSession<any>>(
  create: () => TLocal,
) {
  const locals = new Map<string, TLocal>();
  const localOf = (sessionId: string): TLocal => {
    let local = locals.get(sessionId);
    if (local === undefined) {
      local = create();
      locals.set(sessionId, local);
    }
    return local;
  };
  const forget = (sessionId: string, local: TLocal) => {
    if (
      local.claims === 0 &&
      local.driving === 0 &&
      local.waiters.size === 0 &&
      local.controls.length === 0
    ) {
      locals.delete(sessionId);
    }
  };
  const claimed = async <T>(sessionId: string, run: (local: TLocal) => Promise<T>): Promise<T> => {
    const local = localOf(sessionId);
    local.claims += 1;
    try {
      return await run(local);
    } finally {
      local.claims -= 1;
      forget(sessionId, local);
    }
  };
  return { claimed, forget, get: (sessionId: string) => locals.get(sessionId), localOf };
}

export function registerDeliveryWaiter<TResult extends ActorDeliverResult>(
  local: BaseLocalSession<TResult>,
  deliveryId: string,
  signal?: AbortSignal,
) {
  let waiter!: ActorWaiter<TResult>;
  const outcome = new Promise<TResult>((resolve, reject) => {
    waiter = { reject, resolve, signal };
  });
  outcome.catch(() => undefined);
  const waiters = local.waiters.get(deliveryId) ?? new Set();
  local.waiters.set(deliveryId, waiters.add(waiter));
  const leave = () => {
    waiters.delete(waiter);
    if (waiters.size === 0 && local.waiters.get(deliveryId) === waiters) {
      local.waiters.delete(deliveryId);
    }
  };
  return { leave, outcome, waiter };
}

export function observeMailboxForSlice(
  state: Pick<ActorDriveState<SessionRecord, any, any>, "fence" | "knownInputs" | "local">,
  latest: Pick<SessionRecord, "auth" | "cancelRequested" | "pendingInputs" | "state">,
): void {
  const { fence, knownInputs, local } = state;
  if (local.fence !== fence || local.slice === undefined) return;
  const latestCancel = cancelIntentOf(latest.cancelRequested);
  if (cancelIntentMatchesTurn(latestCancel, local.activeTurnId)) {
    local.cancelling = latestCancel;
    local.slice.abort();
  } else if (
    latest.pendingInputs.some(
      (input) =>
        hasTurnPayload(input) &&
        !knownInputs.has(deliveryIdOf(input)) &&
        canAdmitDuringActiveTurn(latest.state, input, local.activeTurnAuth, latest.auth),
    )
  ) {
    local.steering?.abort();
  }
}

export function isNonInterruptingControl(control: CoreControl | undefined): boolean {
  if (control === undefined) return false;
  if (typeof control === "string") return control === "compact";
  return (
    control.kind === "compact" ||
    control.kind === "settle-control" ||
    control.kind === "settle-relayed"
  );
}

function isCoalescableQueuedMessage(entry: PendingDelivery): boolean {
  return (
    entry.message !== undefined &&
    entry.outputSchema === undefined &&
    entry.answers === undefined &&
    entry.authorizationCallbacks === undefined &&
    entry.continuationWakes === undefined &&
    entry.runtimeActionResults === undefined &&
    entry.auth != null &&
    typeof entry.auth.principalId === "string" &&
    entry.auth.principalId.length > 0
  );
}

function sameAuthenticatedPrincipal(
  a: PendingDelivery["auth"],
  b: PendingDelivery["auth"],
): boolean {
  return (
    a != null &&
    b != null &&
    a.principalType === b.principalType &&
    a.principalId === b.principalId &&
    a.issuer === b.issuer
  );
}

function mergeChannelMeta(
  current: ChannelDeliveryMeta | undefined,
  next: ChannelDeliveryMeta | undefined,
): ChannelDeliveryMeta | undefined {
  if (next === undefined) return current;
  if (current === undefined) return next;
  const continuationToken = next.continuationToken ?? current.continuationToken;
  const hasStatePatch = current.statePatch !== undefined || next.statePatch !== undefined;
  return {
    channelKey: current.channelKey,
    ...(continuationToken !== undefined && { continuationToken }),
    ...(hasStatePatch && {
      statePatch: {
        ...current.statePatch,
        ...next.statePatch,
      },
    }),
  };
}

function mergeUserStatePatches(
  batch: readonly PendingDelivery[],
): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined;
  let deleted: Set<string> | undefined;
  for (const entry of batch) {
    const patch = entry.userStatePatch;
    if (patch === undefined) continue;
    merged ??= {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === DELETED_USER_STATE_KEYS_STATE_KEY) continue;
      deleted?.delete(key);
      merged[key] = value;
    }
    const rawDeleted = patch[DELETED_USER_STATE_KEYS_STATE_KEY];
    if (Array.isArray(rawDeleted)) {
      deleted ??= new Set<string>();
      for (const key of rawDeleted) {
        if (typeof key !== "string" || key.length === 0) continue;
        delete merged[key];
        deleted.add(key);
      }
    }
  }
  if (merged === undefined) return undefined;
  if (deleted !== undefined && deleted.size > 0) {
    merged[DELETED_USER_STATE_KEYS_STATE_KEY] = [...deleted];
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function coalesceQueuedBatch(pending: readonly PendingDelivery[]): PendingDelivery | undefined {
  const first = pending[0];
  if (first === undefined || pending.length < 2 || !isCoalescableQueuedMessage(first)) {
    return first;
  }
  const batch: PendingDelivery[] = [first];
  let channelKey = first.channelMeta?.channelKey;
  for (let i = 1; i < pending.length; i += 1) {
    const next = pending[i]!;
    if (!isCoalescableQueuedMessage(next) || !sameAuthenticatedPrincipal(first.auth, next.auth)) {
      break;
    }
    if (
      next.channelMeta !== undefined &&
      channelKey !== undefined &&
      next.channelMeta.channelKey !== channelKey
    ) {
      break;
    }
    channelKey ??= next.channelMeta?.channelKey;
    batch.push(next);
  }
  if (batch.length === 1) return first;
  const deliveries = batch.flatMap((entry) =>
    entry.deliveries !== undefined && entry.deliveries.length > 0
      ? entry.deliveries
      : entry.deliveryId !== undefined
        ? [{ deliveryId: entry.deliveryId, parts: [] }]
        : [],
  );
  const context = batch.flatMap((entry) => entry.context ?? []);
  const clientContext = batch.flatMap((entry) => entry.clientContext ?? []);
  const inputTexts = batch.flatMap((entry) =>
    typeof entry.inputText === "string" && entry.inputText.length > 0 ? [entry.inputText] : [],
  );
  const mergedUserStatePatch = mergeUserStatePatches(batch);
  let mergedChannelMeta: ChannelDeliveryMeta | undefined;
  for (const entry of batch) {
    mergedChannelMeta = mergeChannelMeta(mergedChannelMeta, entry.channelMeta);
  }
  const allStrings = batch.every((entry) => typeof entry.message === "string");
  const mergedMessage = allStrings
    ? batch.map((entry) => entry.message as string).join("\n\n")
    : batch.flatMap((entry) =>
        typeof entry.message === "string"
          ? [{ text: entry.message, type: "text" as const }]
          : Array.isArray(entry.message)
            ? entry.message
            : [],
      );
  return {
    ...first,
    ...(mergedChannelMeta !== undefined && { channelMeta: mergedChannelMeta }),
    ...(clientContext.length > 0 && { clientContext }),
    ...(context.length > 0 && { context }),
    ...(inputTexts.length > 0 && { inputText: inputTexts.join("\n\n") }),
    ...(mergedUserStatePatch !== undefined && { userStatePatch: mergedUserStatePatch }),
    deliveries,
    message: mergedMessage,
  };
}

export function planActorSlice<TResult extends ActorDeliverResult>(
  state: ActorDriveState<SessionRecord, TResult, any>,
  session: HarnessSession,
  maxStepsPerTurn: number,
  overrideStop?: CoreStop,
  overrideControl?: CoreControl,
): ActorSlicePlan {
  const { local, record } = state;
  state.activeControl = local.controls.shift();
  const hookEnd =
    state.activeControl === undefined && overrideControl === undefined && !isSessionEnded(record)
      ? record.reactions?.sessionEnd
      : undefined;
  const control: CoreControl | undefined =
    state.activeControl?.control ??
    overrideControl ??
    (hookEnd !== undefined ? { kind: "end", reason: `hook:${hookEnd.hook}` } : undefined);
  const turnId = activeTurnOf(session.state);
  local.activeTurnId = turnId;
  const counted = record.turnSteps;
  const steps = counted !== undefined && counted.turnId === turnId ? counted.steps : 0;
  if (
    (control !== undefined && !isNonInterruptingControl(control)) ||
    (local.cancelling.kind === "turn" && local.cancelling.turnId !== turnId)
  ) {
    local.cancelling = NO_CANCEL;
  }
  let stop: CoreStop | undefined;
  if (control === undefined) {
    if (
      cancelIntentMatchesTurn(local.cancelling, turnId) ||
      cancelIntentMatchesTurn(cancelIntentOf(record.cancelRequested), turnId)
    ) {
      stop = "cancel";
    } else if (overrideStop !== undefined) {
      stop = overrideStop;
    } else if (
      turnId !== undefined &&
      record.hasRunnableWork === true &&
      steps >= maxStepsPerTurn
    ) {
      stop = {
        code: "TURN_STEP_LIMIT",
        message: `The turn ran ${steps} steps without settling.`,
      };
    }
  }
  let taken: PendingDelivery | undefined;
  if (control === undefined) {
    if (stop === undefined) {
      taken =
        turnId === undefined
          ? coalesceQueuedBatch(record.pendingInputs)
          : record.pendingInputs.find((entry) =>
              canAdmitDuringActiveTurn(record.state, entry, local.activeTurnAuth, record.auth),
            );
    } else if (stop === "cancel" && turnId === undefined) {
      taken = record.pendingInputs[0];
    }
  }
  state.taken = taken;
  if (turnId === undefined) {
    local.activeTurnAuth = state.taken?.auth;
  } else if (record.auth !== undefined) {
    local.activeTurnAuth = record.auth.current;
  }
  const takenId = deliveryIdOf(state.taken);
  if (takenId !== undefined) state.takenIds.add(takenId);
  for (const d of state.taken?.deliveries ?? []) {
    state.takenIds.add(d.deliveryId);
  }
  state.knownInputs = new Set(record.pendingInputs.map(deliveryIdOf));
  return { control, steps, stop, takenId, turnId };
}

export function collectSliceAbortSignal(
  state: ActorDriveState<SessionRecord, any, any>,
  plan: ActorSlicePlan,
  leaseLostSignal: AbortSignal,
  claimSignal?: AbortSignal,
): AbortSignal {
  return AbortSignal.any(
    [
      state.local.slice?.signal,
      leaseLostSignal,
      claimSignal,
      state.activeControl?.signal,
      ...[...state.local.waiters].flatMap(([id, waiters]) =>
        id === plan.takenId || (plan.turnId !== undefined && state.turnOf.get(id) === plan.turnId)
          ? [...waiters].map((waiter) => waiter.signal)
          : [],
      ),
    ].filter((signal) => signal !== undefined),
  );
}

function takenDeliveryIds(taken: PendingDelivery | undefined): Set<string> {
  const ids = new Set<string>();
  if (taken === undefined) return ids;
  const primary = deliveryIdOf(taken);
  if (primary !== undefined) ids.add(primary);
  for (const d of taken.deliveries ?? []) ids.add(d.deliveryId);
  return ids;
}

export function withoutTakenDelivery(
  pending: readonly PendingDelivery[],
  taken: PendingDelivery | undefined,
): readonly PendingDelivery[] {
  if (taken === undefined) return pending;
  const ids = takenDeliveryIds(taken);
  if (ids.size === 0) return pending.slice(1);
  return pending.filter((entry) => {
    const id = deliveryIdOf(entry);
    return id === undefined || !ids.has(id);
  });
}

interface ActorCommit {
  readonly snapshot: Omit<CoreSnapshot, "react">;
  readonly taken?: PendingDelivery;
  readonly runnable: boolean;
  readonly cancelled?: true;
  readonly hasControls: boolean;
  readonly forceRelease?: boolean;
  readonly turnSteps?: SessionRecord["turnSteps"];
  readonly wakeAt?: number;
  readonly ownerId: string;
  readonly leaseMs: number;
  readonly now: number;
  readonly historyChunkIds: readonly string[];
  readonly facts?: readonly SessionEvent[];
  readonly firstSeq?: number;
  readonly holdLeaseForChannel?: boolean;
}

export function shouldRetainActorLease(
  record: Pick<
    SessionRecord,
    "auth" | "cancelRequested" | "hasRunnableWork" | "pendingInputs" | "reactions" | "state"
  >,
  opts: { readonly hasControls: boolean; readonly forceRelease?: boolean },
): boolean {
  if (opts.forceRelease === true) return false;
  const projection = storedProjection(record.state);
  if (projection.view.session.status === "ended") return false;
  return (
    record.hasRunnableWork === true ||
    hasActiveCancel(record) ||
    hasAdmittablePendingInput(record) ||
    opts.hasControls ||
    record.reactions?.sessionEnd !== undefined
  );
}

export function projectActorCheckpoint(latest: SessionRecord, commit: ActorCommit): SessionRecord {
  const {
    cancelled,
    facts,
    firstSeq,
    forceRelease,
    hasControls,
    historyChunkIds,
    holdLeaseForChannel,
    leaseMs,
    now,
    ownerId,
    runnable,
    snapshot,
    taken,
    turnSteps,
    wakeAt,
  } = commit;
  const { session } = snapshot;
  const context = splitSessionContext(snapshot.serializedContext);
  const projection = storedProjection(session.state);
  const ended = projection.view.session.status === "ended";
  const id = deliveryIdOf(taken);
  const ikOf = (entry: PendingDelivery | undefined): string | undefined => {
    if (entry?.idempotencyKey === undefined) return undefined;
    return entry.idempotencyBatchIndex !== undefined
      ? `ik:${entry.idempotencyKey}#${entry.idempotencyBatchIndex}`
      : `ik:${entry.idempotencyKey}`;
  };
  const ik = ikOf(taken);
  const takenIds = takenDeliveryIds(taken);
  const consumedPending =
    taken === undefined
      ? []
      : takenIds.size === 0
        ? latest.pendingInputs.slice(0, 1)
        : latest.pendingInputs.filter((entry) => {
            const entryId = deliveryIdOf(entry);
            return entryId !== undefined && takenIds.has(entryId);
          });
  const coalescedIdempotencyKeys = consumedPending.flatMap((entry) => {
    const key = ikOf(entry);
    return key !== undefined ? [key] : [];
  });
  let pendingInputs = ended ? [] : withoutTakenDelivery(latest.pendingInputs, taken);
  const recordedIds = [
    ...new Set([
      ...(id !== undefined ? [id] : []),
      ...(taken?.deliveries ?? []).map((entry) => entry.deliveryId),
      ...(ik !== undefined ? [ik] : []),
      ...coalescedIdempotencyKeys,
    ]),
  ];
  const deliveredIds =
    recordedIds.length === 0
      ? latest.deliveredIds
      : [...(latest.deliveredIds ?? []), ...recordedIds].slice(-DELIVERED_ID_LIMIT);
  const activeTurn = activeTurnIdOf(projection);
  const hookEnd = !ended ? context.reactions?.sessionEnd : undefined;
  if (!ended && hookEnd === undefined && activeTurn === undefined && pendingInputs.length === 0) {
    const latestTurnId = latestTurnIdOf(projection);
    const continuation =
      latestTurnId !== undefined && context.reactions?.continuation?.turnId === latestTurnId
        ? context.reactions.continuation.delivery
        : undefined;
    if (continuation !== undefined) {
      const key = continuation.idempotencyKey;
      const alreadyDelivered = key !== undefined && (deliveredIds ?? []).includes(key);
      if (!alreadyDelivered) {
        const nextInput = continuationToStepInput(continuation);
        if (nextInput !== undefined) {
          pendingInputs = [...pendingInputs, nextInput];
        }
      }
    }
  }
  const cancelRequested: true | string | undefined =
    !ended &&
    cancelled !== true &&
    latest.cancelRequested !== undefined &&
    (latest.cancelRequested === true
      ? runnable || activeTurn !== undefined
      : activeTurn === latest.cancelRequested)
      ? latest.cancelRequested
      : undefined;
  const channel = projectChannelBinding(latest.channel, taken, facts ?? [], firstSeq);
  const hasRunnableWork = !ended && runnable ? true : undefined;
  const holdForChannel =
    holdLeaseForChannel === true && channel !== undefined && channel.retired !== true;
  const leased =
    holdForChannel ||
    shouldRetainActorLease(
      {
        auth: context.auth,
        cancelRequested,
        hasRunnableWork,
        pendingInputs,
        reactions: context.reactions,
        state: session.state,
      },
      { forceRelease, hasControls },
    );
  return {
    ...unknownSessionRecordFields(latest),
    ...context,
    ...(channel !== undefined && { channel }),
    cancelRequested,
    compaction: session.compaction,
    continuationToken: session.continuationToken,
    deliveredIds,
    fence: latest.fence,
    hasRunnableWork,
    historyChunkIds,
    leaseExpiresAt: leased ? now + leaseMs : undefined,
    linesClosed: ended ? true : latest.linesClosed,
    outputSchema: activeTurn === undefined ? undefined : session.outputSchema,
    activeUploadPolicy: snapshot.activeUploadPolicy,
    ownerId: leased ? ownerId : undefined,
    pendingInputs,
    rootSessionId: latest.rootSessionId,
    schemaVersion: latest.schemaVersion,
    sessionId: session.sessionId,
    state: session.state,
    turnSteps: turnSteps?.turnId === activeTurn ? turnSteps : undefined,
    updatedAt: now,
    wakeAt: ended ? undefined : wakeAt,
  };
}

export function resolveCompletedSliceMeta(
  state: ActorDriveState<SessionRecord, any, any>,
  plan: ActorSlicePlan,
  sessionState: SessionRecord["state"],
  stepsRun: number,
) {
  const after = storedProjection(sessionState);
  const afterTurnId = activeTurnIdOf(after);
  const latestTurnId = after.view.session.latestTurnId;
  const takenTurnId =
    plan.takenId === undefined
      ? undefined
      : (after.view.deliveries[plan.takenId]?.turnId ?? afterTurnId ?? latestTurnId);
  if (takenTurnId !== undefined) state.turnOf.set(plan.takenId!, takenTurnId);
  const turnSteps =
    afterTurnId === undefined
      ? undefined
      : {
          steps: (afterTurnId === plan.turnId ? plan.steps : 0) + stepsRun,
          turnId: afterTurnId,
        };
  return { after, afterTurnId, latestTurnId, turnSteps };
}

export function finishSliceOutcome(
  state: ActorDriveState<SessionRecord, any, any>,
  afterTurnId: string | undefined,
  latestTurnId: string | undefined,
  outcome: StepOutcome,
  cancelled: true | undefined,
  nowMs: number,
): SettledTurn | undefined {
  const completedControl = state.activeControl;
  state.activeControl = undefined;
  if (afterTurnId === undefined && state.local.fence === state.fence)
    state.local.activeTurnAuth = undefined;
  completedControl?.resolve(buildActorReport(state.record, false, nowMs, { exit: outcome }));
  const turn = outcome.kind === "settled" ? outcome.turn : undefined;
  if (
    latestTurnId !== undefined &&
    latestTurnId !== afterTurnId &&
    !state.settledOf.has(latestTurnId)
  ) {
    state.settledOf.set(latestTurnId, { cancelled, settledTurn: turn });
  }
  return turn;
}

export function settleActiveWaiters(
  state: ActorDriveState<SessionRecord, any, any>,
  exit: StepOutcome,
  final: boolean,
  nowMs: number,
  handover?: true,
): void {
  const { local, record } = state;
  const projection = storedProjection(record.state);
  const active = activeTurnIdOf(projection);
  const working = exit.kind === "continue" || record.pendingInputs.length > 0;
  const resolveAll = (id: string, pending: boolean, settled?: ActorOutcome) => {
    const matching = takeWaiters(local, id, state.fence);
    if (matching.length === 0) return;
    const result = buildActorReport(record, pending, nowMs, {
      ...settled,
      deliveryId: id,
      exit,
      ...(handover && { handover: true as const }),
    });
    for (const waiter of matching) waiter.resolve(result);
  };
  for (const id of state.takenIds) {
    if (!local.waiters.has(id)) continue;
    const turnId = projection.view.deliveries[id]?.turnId ?? state.turnOf.get(id);
    const pending = record.pendingInputs.some((item) => deliveryIdOf(item) === id);
    const settled =
      turnId === undefined || turnId === active ? undefined : state.settledOf.get(turnId);
    if (!final && (pending || (settled === undefined && working))) continue;
    resolveAll(id, pending, settled);
  }
  if (final) {
    for (const id of local.waiters.keys()) {
      resolveAll(
        id,
        record.pendingInputs.some((item) => deliveryIdOf(item) === id),
      );
    }
  }
}

export function settleEndedWaiters(
  state: ActorDriveState<SessionRecord, any, any>,
  outcome: StepOutcome,
  nowMs: number,
): void {
  const { local, record } = state;
  const exit: StepOutcome =
    outcome.kind === "ended" ? outcome : { kind: "ended", output: undefined };
  for (const pending of local.controls.splice(0)) {
    pending.resolve(buildActorReport(record, false, nowMs, { exit }));
  }
  for (const [id, waiters] of local.waiters) {
    const result = buildActorReport(record, false, nowMs, { deliveryId: id, exit });
    for (const waiter of waiters) waiter.resolve(result);
  }
  local.waiters.clear();
}

export function rejectFailedWaiters(
  state: ActorDriveState<SessionRecord, any, any>,
  error: unknown,
  nowMs: number,
): void {
  const { fence, local, record } = state;
  const failedControl = state.activeControl;
  state.activeControl = undefined;
  failedControl?.reject(error);
  if (local.fence === fence) for (const pending of local.controls.splice(0)) pending.reject(error);
  for (const id of local.waiters.keys()) {
    for (const waiter of takeWaiters(local, id, fence)) {
      if (state.takenIds.has(id) || state.takenIds.size === 0) waiter.reject(error);
      else waiter.resolve(buildActorReport(record, true, nowMs, { deliveryId: id }));
    }
  }
}

export function createActorControls<
  TLocal extends BaseLocalSession<ActorDeliverResult>,
  TClaim extends {
    readonly acquired: boolean;
    readonly ended?: true;
    readonly queued?: true;
    readonly record: SessionRecord;
  },
>(
  claimed: <T>(sessionId: string, run: (local: TLocal) => Promise<T>) => Promise<T>,
  forget: (sessionId: string, local: TLocal) => void,
  now: () => number,
  acquireForControl: (sessionId: string, control?: CoreControl) => Promise<TClaim>,
  acquireForCancel: (sessionId: string, turnId?: string) => Promise<TClaim | undefined>,
  drive: (sessionId: string, claim: TClaim, local: TLocal) => Promise<ActorDeliverResult>,
) {
  return {
    cancel: (
      sessionId: string,
      options?: { readonly turnId?: string | null; readonly onMatch?: () => void },
    ): Promise<ActorDeliverResult | undefined> =>
      claimed(sessionId, async (local) => {
        const turnId = options?.turnId;
        if (turnId === null || turnId === "") return undefined;
        if (local.driving > 0) {
          if (turnId !== undefined && local.activeTurnId !== turnId) return undefined;
          local.cancelling = cancelIntentOf(turnId ?? true);
          local.slice?.abort();
          options?.onMatch?.();
          return undefined;
        }
        const claim = await acquireForCancel(sessionId, turnId);
        if (claim === undefined) return undefined;
        if (!claim.acquired) {
          if (!claim.ended && (turnId === undefined || turnId === activeTurnOf(claim.record.state)))
            options?.onMatch?.();
          return buildActorReport(claim.record, false, now());
        }
        local.cancelling = cancelIntentOf(turnId ?? true);
        options?.onMatch?.();
        return await drive(sessionId, claim, local);
      }),
    redrive(sessionId: string, local: TLocal): void {
      local.driving += 1;
      const finish = (
        settleControl: (control: ActorControlRequest<ActorDeliverResult>) => void,
      ) => {
        local.cancelling = NO_CANCEL;
        for (const pending of local.controls.splice(0)) settleControl(pending);
        local.driving -= 1;
        forget(sessionId, local);
      };
      void acquireForControl(sessionId, local.controls[0]?.control).then(
        (next) => {
          if (next.acquired) {
            local.driving -= 1;
            return drive(sessionId, next, local).catch(() => undefined);
          }
          const res = reportUnacquiredClaim(next, now());
          finish((pending) => pending.resolve(res));
        },
        (err: unknown) => finish((pending) => pending.reject(err)),
      );
    },
    runControl: (
      sessionId: string,
      control: CoreControl,
      options?: { readonly abortSignal?: AbortSignal },
    ): Promise<ActorDeliverResult> =>
      claimed(sessionId, async (local) => {
        const enqueue = (): Promise<ActorDeliverResult> =>
          new Promise<ActorDeliverResult>((resolve, reject) => {
            local.controls.push({ control, reject, resolve, signal: options?.abortSignal });
          });
        if (local.driving > 0) {
          const pending = enqueue();
          if (!isNonInterruptingControl(control)) {
            local.cancelling = CANCEL_ANY;
            local.slice?.abort();
          }
          return await pending;
        }
        const claim = await acquireForControl(sessionId, control);
        if (!claim.acquired) return reportUnacquiredClaim(claim, now());
        const pending = enqueue();
        drive(sessionId, claim, local).catch(() => undefined);
        return await pending;
      }),
  };
}
