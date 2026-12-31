import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { CoreControl, CoreSnapshot, CoreStop } from "#execution/core/core-step.js";
import { coalesceTurnInputs } from "#harness/messages.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput, SettledTurn, StepOutcome } from "#harness/types.js";
import { canCoalesceFollowup } from "#kernel/admission.js";
import {
  ANONYMOUS_PRINCIPAL,
  continueTurnAuth,
  principalOf,
  type PrincipalAuth,
} from "#kernel/principal.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { UserPart } from "#protocol/session-events/envelope.js";
import { activeTurnIdOf, latestTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import type { PendingContinuationDelivery } from "#shared/continuation.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import { definedFields } from "#shared/objects.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { ActorDeliverResult } from "./fenced-actor.js";
import {
  activeTurnOf,
  cancelMatchesTurn,
  canAdmitDuringActiveTurn,
  deliveryDedupeKeysOf,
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
} from "./session-record.js";

export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_MAX_STEPS_PER_SLICE = 1;
export const DEFAULT_MAX_STEPS_PER_TURN = 500;
export const DELIVERED_ID_LIMIT = 256;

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
  activeControl?: CoreControl;
  activeTurnAuth?: PrincipalAuth | null;
  activeTurnId?: string;
  cancelDeliveryId?: string;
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
  readonly preSteered?: true;
  readonly steps: number;
  readonly stop: CoreStop | undefined;
  readonly takenId: string | undefined;
  readonly takenIds: readonly string[];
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
    continuation.auth !== undefined ? continuation.auth : null;
  const metaList = continuation.deliveryMetadata;
  const deliveries =
    metaList !== undefined && metaList.length > 0
      ? metaList.map((meta, index) => {
          const payload =
            (meta.payloadIndex !== undefined
              ? continuation.payloads[meta.payloadIndex]
              : undefined) ?? continuation.payloads[index];
          const source = definedFields({
            channel: meta.channelKind ?? "runtime",
            channelName: meta.channelName,
            hook: meta.hook,
          });
          return {
            deliveryId: meta.deliveryId ?? deliveryId,
            parts: textPartsOf(payload?.message),
            source,
          };
        })
      : [{ deliveryId, parts: textPartsOf(message) }];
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

export function addressDeliveryInput(
  input: HarnessStepInput,
  channelMeta?: ChannelDeliveryMeta,
  idempotencyKey?: string,
  userStatePatch?: JsonObject,
) {
  const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
  const base = toPendingDelivery(input);
  const addressed: PendingDelivery = {
    ...(base.deliveries !== undefined
      ? base
      : { ...base, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }),
    ...(channelMeta !== undefined && { channelMeta }),
    ...(idempotencyKey !== undefined && { idempotencyKey }),
    ...(userStatePatch !== undefined && { userStatePatch }),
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
  claim: { readonly record: SessionRecord; readonly ended?: true },
  nowMs: number,
): ActorDeliverResult =>
  buildActorReport(
    claim.record,
    false,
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
  if (
    local.activeControl === undefined &&
    cancelIntentMatchesTurn(latestCancel, local.activeTurnId)
  ) {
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

function isNonAbortingControl(control: CoreControl | undefined): boolean {
  const kind =
    control === undefined ? undefined : typeof control === "string" ? control : control.kind;
  return kind === "compact" || kind === "cancel-ignored";
}

export function planActorSlice<TResult extends ActorDeliverResult>(
  state: ActorDriveState<SessionRecord, TResult, any>,
  session: HarnessSession,
  maxStepsPerTurn: number,
  overrideStop?: CoreStop,
): ActorSlicePlan {
  const { local, record } = state;
  state.activeControl = local.controls.shift();
  const hookEnd =
    state.activeControl === undefined && !isSessionEnded(record)
      ? record.reactions?.sessionEnd
      : undefined;
  const control: CoreControl | undefined =
    state.activeControl?.control ??
    (hookEnd !== undefined ? { hook: hookEnd.hook, kind: "end" } : undefined);
  const turnId = activeTurnOf(session.state);
  local.activeTurnId = turnId;
  const counted = record.turnSteps;
  const steps = counted !== undefined && counted.turnId === turnId ? counted.steps : 0;
  if (
    (control !== undefined && !isNonAbortingControl(control)) ||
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
  let hasQueuedSamePrincipalSteer = false;
  const takenIds: string[] = [];
  if (control === undefined) {
    if (stop === undefined) {
      if (turnId === undefined) {
        const first = record.pendingInputs[0];
        if (first !== undefined) {
          let current: PendingDelivery = first;
          const firstId = deliveryIdOf(first);
          if (firstId !== undefined) takenIds.push(firstId);
          const canBatchStart = (entry: PendingDelivery): boolean =>
            hasTurnPayload(entry) &&
            !entry.deliveries?.some((d) => d.reply === true) &&
            entry.answers === undefined &&
            entry.authorizationCallbacks === undefined &&
            entry.continuationWakes === undefined &&
            entry.outputSchema === undefined &&
            entry.toolStubs === undefined;
          if (canBatchStart(first)) {
            const firstPrincipal = principalOf(first.auth);
            if (firstPrincipal !== ANONYMOUS_PRINCIPAL) {
              let batchedThrough = 0;
              for (let i = 1; i < record.pendingInputs.length; i++) {
                const next = record.pendingInputs[i]!;
                if (
                  !canBatchStart(next) ||
                  current.channelMeta?.channelKey !== next.channelMeta?.channelKey ||
                  !canCoalesceFollowup(current.auth, undefined, {
                    auth: next.auth,
                    preserveAuthAttributes: next.preserveAuthAttributes,
                    reply: next.deliveries?.some((d) => d.reply === true) ? true : undefined,
                  })
                ) {
                  break;
                }
                const preserve =
                  current.preserveAuthAttributes !== undefined &&
                  next.preserveAuthAttributes !== undefined
                    ? [
                        ...new Set([
                          ...current.preserveAuthAttributes,
                          ...next.preserveAuthAttributes,
                        ]),
                      ]
                    : (next.preserveAuthAttributes ?? current.preserveAuthAttributes);
                const nextAuth = continueTurnAuth(current.auth, next.auth, undefined, preserve);
                const merged = coalesceTurnInputs(current, next);
                const { inputText: _staleInputText, ...currentWithoutInputText } = current;
                const preservedInputText =
                  current.message !== undefined && next.message !== undefined
                    ? undefined
                    : current.message !== undefined
                      ? current.inputText
                      : next.inputText;
                const mergedClientContext =
                  current.clientContext !== undefined && next.clientContext !== undefined
                    ? [...current.clientContext, ...next.clientContext]
                    : (next.clientContext ?? current.clientContext);
                let mergedChannelMeta = next.channelMeta ?? current.channelMeta;
                if (current.channelMeta !== undefined && next.channelMeta !== undefined) {
                  const continuationToken =
                    next.channelMeta.continuationToken ?? current.channelMeta.continuationToken;
                  const statePatch =
                    current.channelMeta.statePatch !== undefined ||
                    next.channelMeta.statePatch !== undefined
                      ? { ...current.channelMeta.statePatch, ...next.channelMeta.statePatch }
                      : undefined;
                  const userStatePatch =
                    current.channelMeta.userStatePatch !== undefined ||
                    next.channelMeta.userStatePatch !== undefined
                      ? {
                          ...current.channelMeta.userStatePatch,
                          ...next.channelMeta.userStatePatch,
                        }
                      : undefined;
                  mergedChannelMeta = {
                    channelKey: current.channelMeta.channelKey,
                    ...(continuationToken !== undefined && { continuationToken }),
                    ...(statePatch !== undefined && { statePatch }),
                    ...(userStatePatch !== undefined && { userStatePatch }),
                  };
                }
                const mergedUserStatePatch =
                  current.userStatePatch !== undefined || next.userStatePatch !== undefined
                    ? { ...current.userStatePatch, ...next.userStatePatch }
                    : undefined;
                current = {
                  ...currentWithoutInputText,
                  ...merged,
                  ...(mergedChannelMeta !== undefined && { channelMeta: mergedChannelMeta }),
                  ...(mergedUserStatePatch !== undefined && {
                    userStatePatch: mergedUserStatePatch,
                  }),
                  ...(preservedInputText !== undefined && { inputText: preservedInputText }),
                  ...(mergedClientContext !== undefined && { clientContext: mergedClientContext }),
                  ...(nextAuth !== undefined && { auth: nextAuth }),
                  ...(preserve !== undefined && { preserveAuthAttributes: preserve }),
                };
                const nextId = deliveryIdOf(next);
                if (nextId !== undefined) takenIds.push(nextId);
                batchedThrough = i;
              }
              for (let i = batchedThrough + 1; i < record.pendingInputs.length; i++) {
                const queued = record.pendingInputs[i]!;
                if (
                  canBatchStart(queued) &&
                  queued.turnPolicy !== "queue" &&
                  principalOf(queued.auth) === firstPrincipal
                ) {
                  hasQueuedSamePrincipalSteer = true;
                  break;
                }
              }
            }
          }
          taken = current;
        }
      } else {
        taken = record.pendingInputs.find((entry) =>
          canAdmitDuringActiveTurn(record.state, entry, local.activeTurnAuth, record.auth),
        );
        const id = deliveryIdOf(taken);
        if (id !== undefined) takenIds.push(id);
      }
    } else if (stop === "cancel" && turnId === undefined) {
      taken = record.pendingInputs[0];
      const id = deliveryIdOf(taken);
      if (id !== undefined) takenIds.push(id);
    }
  }
  state.taken = taken;
  if (turnId === undefined) {
    local.activeTurnAuth = state.taken?.auth;
  } else if (record.auth !== undefined) {
    local.activeTurnAuth = record.auth.current;
  }
  const takenId = deliveryIdOf(state.taken);
  for (const id of takenIds) state.takenIds.add(id);
  state.knownInputs = new Set(record.pendingInputs.map(deliveryIdOf));
  return {
    control,
    ...(hasQueuedSamePrincipalSteer && { preSteered: true as const }),
    steps,
    stop,
    takenId,
    takenIds,
    turnId,
  };
}

export function collectSliceAbortSignal(
  state: ActorDriveState<SessionRecord, any, any>,
  plan: ActorSlicePlan,
  leaseLostSignal: AbortSignal,
  claimSignal?: AbortSignal,
): AbortSignal {
  const takenSet = new Set(plan.takenIds);
  if (plan.takenId !== undefined) takenSet.add(plan.takenId);
  return AbortSignal.any(
    [
      state.local.slice?.signal,
      leaseLostSignal,
      claimSignal,
      state.activeControl?.signal,
      ...[...state.local.waiters].flatMap(([id, waiters]) =>
        takenSet.has(id) || (plan.turnId !== undefined && state.turnOf.get(id) === plan.turnId)
          ? [...waiters].map((waiter) => waiter.signal)
          : [],
      ),
    ].filter((signal) => signal !== undefined),
  );
}

export function withoutTakenDelivery(
  pending: readonly PendingDelivery[],
  taken: PendingDelivery | undefined,
): readonly PendingDelivery[] {
  if (taken === undefined) return pending;
  const ids = new Set<string>();
  const primary = deliveryIdOf(taken);
  if (primary !== undefined) ids.add(primary);
  for (const d of taken.deliveries ?? []) {
    ids.add(d.deliveryId);
  }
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
  const takenDeliveryIds: string[] = [];
  const pushKey = (key: string | undefined) => {
    if (key !== undefined && !takenDeliveryIds.includes(key)) takenDeliveryIds.push(key);
  };
  const takenIdSet = new Set<string>();
  const primaryTakenId = deliveryIdOf(taken);
  if (primaryTakenId !== undefined) takenIdSet.add(primaryTakenId);
  for (const entry of taken?.deliveries ?? []) takenIdSet.add(entry.deliveryId);
  for (const key of deliveryDedupeKeysOf(taken)) pushKey(key);
  for (const pending of latest.pendingInputs) {
    const id = deliveryIdOf(pending);
    if (id !== undefined && takenIdSet.has(id)) {
      for (const key of deliveryDedupeKeysOf(pending)) pushKey(key);
    }
  }
  for (const entry of taken?.deliveries ?? []) pushKey(entry.deliveryId);
  let pendingInputs = ended ? [] : withoutTakenDelivery(latest.pendingInputs, taken);
  const deliveredIds =
    takenDeliveryIds.length === 0
      ? latest.deliveredIds
      : [...(latest.deliveredIds ?? []), ...takenDeliveryIds].slice(-DELIVERED_ID_LIMIT);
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
  const resolvedTakenIds =
    plan.takenIds.length > 0 ? plan.takenIds : plan.takenId !== undefined ? [plan.takenId] : [];
  for (const id of resolvedTakenIds) {
    const idTurnId = after.view.deliveries[id]?.turnId ?? afterTurnId ?? latestTurnId;
    if (idTurnId !== undefined) state.turnOf.set(id, idTurnId);
  }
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
    readonly record: SessionRecord;
  },
>(
  claimed: <T>(sessionId: string, run: (local: TLocal) => Promise<T>) => Promise<T>,
  forget: (sessionId: string, local: TLocal) => void,
  now: () => number,
  acquireForControl: (sessionId: string) => Promise<TClaim>,
  acquireForCancel: (sessionId: string, turnId?: string) => Promise<TClaim | undefined>,
  drive: (sessionId: string, claim: TClaim, local: TLocal) => Promise<ActorDeliverResult>,
  acquireExisting?: (sessionId: string) => Promise<TClaim | undefined>,
) {
  const runControlInClaim = async (
    local: TLocal,
    sessionId: string,
    control: CoreControl,
    options?: { readonly abortSignal?: AbortSignal; readonly existingOnly?: boolean },
  ): Promise<ActorDeliverResult | undefined> => {
    const enqueue = (): Promise<ActorDeliverResult> =>
      new Promise<ActorDeliverResult>((resolve, reject) => {
        local.controls.push({ control, reject, resolve, signal: options?.abortSignal });
      });
    if (local.driving > 0) {
      const pending = enqueue();
      if (!isNonAbortingControl(control)) {
        local.cancelling = CANCEL_ANY;
        local.slice?.abort();
      }
      return await pending;
    }
    const claim =
      options?.existingOnly === true
        ? await acquireExisting?.(sessionId)
        : await acquireForControl(sessionId);
    if (claim === undefined) return undefined;
    if (!claim.acquired) return reportUnacquiredClaim(claim, now());
    const pending = enqueue();
    drive(sessionId, claim, local).catch(() => undefined);
    return await pending;
  };
  return {
    cancel: (
      sessionId: string,
      options?: {
        readonly deliveryId?: string;
        readonly turnId?: string | null;
        readonly onMatch?: () => void;
      },
    ): Promise<ActorDeliverResult | undefined> =>
      claimed(sessionId, async (local) => {
        const settleIgnored = () => {
          if (options?.deliveryId === undefined) return Promise.resolve(undefined);
          const control: CoreControl = {
            deliveryId: options.deliveryId,
            kind: "cancel-ignored",
          };
          if (local.driving > 0) {
            local.controls.push({
              control,
              reject: () => undefined,
              resolve: () => undefined,
            });
            return Promise.resolve(undefined);
          }
          return runControlInClaim(local, sessionId, control, { existingOnly: true });
        };
        const turnId = options?.turnId;
        if (turnId === null || turnId === "") return await settleIgnored();
        if (local.driving > 0) {
          if (local.activeControl !== undefined) return await settleIgnored();
          if (turnId !== undefined && local.activeTurnId !== turnId) return await settleIgnored();
          local.cancelling = cancelIntentOf(turnId ?? true);
          local.cancelDeliveryId = options?.deliveryId;
          local.slice?.abort();
          options?.onMatch?.();
          return undefined;
        }
        const claim = await acquireForCancel(sessionId, turnId);
        if (claim === undefined) return await settleIgnored();
        if (!claim.acquired) {
          if (!claim.ended && (turnId === undefined || turnId === activeTurnOf(claim.record.state)))
            options?.onMatch?.();
          return buildActorReport(claim.record, false, now());
        }
        local.cancelling = cancelIntentOf(turnId ?? true);
        local.cancelDeliveryId = options?.deliveryId;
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
      void acquireForControl(sessionId).then(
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
      claimed(
        sessionId,
        async (local) => (await runControlInClaim(local, sessionId, control, options))!,
      ),
  };
}
