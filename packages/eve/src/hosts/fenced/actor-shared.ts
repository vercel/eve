import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { CoreControl, CoreSnapshot, CoreStop } from "#execution/core/core-step.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput, SettledTurn, StepOutcome } from "#harness/types.js";
import { continueTurnAuth, principalOf, type PrincipalAuth } from "#kernel/principal.js";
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
  type SessionAuthRecord,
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
  switch (intent.kind) {
    case "none":
      return false;
    case "any":
      return true;
    case "turn":
      return turnId !== undefined && intent.turnId === turnId;
  }
}

export interface BaseLocalSession<TResult extends ActorDeliverResult = ActorDeliverResult> {
  activeTurnAuth?: PrincipalAuth | null;
  activeTurnId?: string;
  claims: number;
  driving: number;
  drivingTurn?: boolean;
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
  recordAuth: SessionAuthRecord | undefined,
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
    continuation.auth !== undefined ? continuation.auth : (recordAuth?.current ?? null);
  const principal = continuation.auth
    ? { id: continuation.auth.principalId, type: continuation.auth.principalType ?? "user" }
    : undefined;
  const meta = continuation.deliveryMetadata;
  const deliveries = meta?.length
    ? meta.map((e, i) => ({
        deliveryId: e.deliveryId ?? `${deliveryId}:${String(i)}`,
        parts: textPartsOf(continuation.payloads[e.payloadIndex ?? i]?.message),
        ...(principal && { principal }),
        source: { channel: e.channelKind ?? "http", ...(e.hook !== undefined && { hook: e.hook }) },
      }))
    : [{ deliveryId, parts: textPartsOf(message), ...(principal && { principal }) }];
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

export function addressDeliveryInput(input: HarnessStepInput, channelMeta?: ChannelDeliveryMeta) {
  const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
  const base = toPendingDelivery(input);
  const addressed: PendingDelivery = {
    ...(base.deliveries !== undefined && base.deliveries.length > 0
      ? base
      : { ...base, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }),
    ...(channelMeta !== undefined && { channelMeta }),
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

function mergeQueuedMessages(batch: readonly PendingDelivery[]): MessageContent | undefined {
  const messages = batch
    .map((entry) => entry.message)
    .filter((m): m is MessageContent => m !== undefined);
  if (messages.length === 0) return undefined;
  if (messages.length === 1) return messages[0];
  if (messages.every((m): m is string => typeof m === "string")) {
    return messages.join("\n\n");
  }
  const parts: Exclude<MessageContent, string>[number][] = [];
  for (const m of messages) {
    if (typeof m === "string") parts.push({ text: m, type: "text" });
    else parts.push(...m);
  }
  return parts;
}

function canBatchQueuedDeliveries(first: PendingDelivery, next: PendingDelivery): boolean {
  if (first.turnPolicy !== "queue" || next.turnPolicy !== "queue") return false;
  if (
    first.message === undefined ||
    next.message === undefined ||
    first.answers !== undefined ||
    next.answers !== undefined ||
    first.outputSchema !== undefined ||
    next.outputSchema !== undefined ||
    first.history !== undefined ||
    next.history !== undefined
  ) {
    return false;
  }
  if (first.auth == null || next.auth == null) return false;
  if (principalOf(first.auth) !== principalOf(next.auth)) return false;
  if (JSON.stringify(first.uploadPolicy) !== JSON.stringify(next.uploadPolicy)) return false;
  return true;
}

function takeQueuedBatch(pending: readonly PendingDelivery[]): PendingDelivery | undefined {
  const first = pending[0];
  if (first === undefined) return undefined;
  const batch: PendingDelivery[] = [first];
  for (let i = 1; i < pending.length; i += 1) {
    const next = pending[i]!;
    if (!canBatchQueuedDeliveries(first, next)) break;
    batch.push(next);
  }
  if (batch.length === 1) return first;
  let auth = first.auth;
  for (let i = 1; i < batch.length; i += 1) {
    const nextAuth = batch[i]!.auth;
    if (auth !== undefined && nextAuth !== undefined) {
      auth = continueTurnAuth(auth, nextAuth, undefined, batch[i]!.preserveAuthAttributes);
    }
  }
  const deliveries = batch.flatMap((entry) =>
    entry.deliveries !== undefined
      ? entry.deliveries
      : entry.deliveryId !== undefined
        ? [{ deliveryId: entry.deliveryId, parts: [] }]
        : [],
  );
  const clientContext = batch.flatMap((entry) => entry.clientContext ?? []);
  const context = batch.flatMap((entry) => entry.context ?? []);
  return {
    ...first,
    ...(auth !== undefined && { auth }),
    ...(clientContext.length > 0 && { clientContext }),
    ...(context.length > 0 && { context }),
    ...(deliveries.length > 0 && { deliveries }),
    message: mergeQueuedMessages(batch),
  };
}

function takenDeliveryIdsOf(taken: PendingDelivery | undefined): readonly string[] {
  if (taken === undefined) return [];
  const ids = new Set<string>();
  const primary = deliveryIdOf(taken);
  if (primary !== undefined) ids.add(primary);
  for (const d of taken.deliveries ?? []) ids.add(d.deliveryId);
  return [...ids];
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
  const c =
    control === undefined ? undefined : typeof control === "string" ? control : control.kind;
  if (
    (c !== undefined && c !== "compact" && c !== "ignore-cancel" && c !== "apply-cancel") ||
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
          ? takeQueuedBatch(record.pendingInputs)
          : record.pendingInputs.find((entry) =>
              canAdmitDuringActiveTurn(record.state, entry, local.activeTurnAuth, record.auth),
            );
    } else if (stop === "cancel" && turnId === undefined) {
      taken = record.pendingInputs[0];
    }
  }
  state.taken = taken;
  local.drivingTurn =
    turnId !== undefined ||
    (state.taken !== undefined && control === undefined && stop === undefined);
  if (turnId === undefined) {
    local.activeTurnAuth = state.taken?.auth;
  } else if (record.auth !== undefined) {
    local.activeTurnAuth = record.auth.current;
  }
  const takenId = deliveryIdOf(state.taken);
  for (const id of takenDeliveryIdsOf(state.taken)) state.takenIds.add(id);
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

export function withoutTakenDelivery(
  pending: readonly PendingDelivery[],
  taken: PendingDelivery | undefined,
): readonly PendingDelivery[] {
  if (taken === undefined) return pending;
  const ids = new Set(takenDeliveryIdsOf(taken));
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
  const takenIds = takenDeliveryIdsOf(taken);
  let pendingInputs = ended ? [] : withoutTakenDelivery(latest.pendingInputs, taken);
  const deliveredIds =
    takenIds.length === 0
      ? latest.deliveredIds
      : [...(latest.deliveredIds ?? []), ...takenIds].slice(-DELIVERED_ID_LIMIT);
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
        const nextInput = continuationToStepInput(continuation, context.auth);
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
    readonly record: SessionRecord;
  },
>(
  claimed: <T>(sessionId: string, run: (local: TLocal) => Promise<T>) => Promise<T>,
  forget: (sessionId: string, local: TLocal) => void,
  now: () => number,
  acquireForControl: (sessionId: string) => Promise<TClaim>,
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
          if (local.activeTurnId === undefined && local.drivingTurn !== true) return undefined;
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
      claimed(sessionId, async (local) => {
        const enqueue = (): Promise<ActorDeliverResult> =>
          new Promise<ActorDeliverResult>((resolve, reject) => {
            local.controls.push({ control, reject, resolve, signal: options?.abortSignal });
          });
        if (local.driving > 0) {
          const pending = enqueue();
          const kind = typeof control === "string" ? control : control.kind;
          if (kind !== "compact" && kind !== "ignore-cancel" && kind !== "apply-cancel") {
            local.cancelling = CANCEL_ANY;
            local.slice?.abort();
          }
          return await pending;
        }
        const claim = await acquireForControl(sessionId);
        if (!claim.acquired) return reportUnacquiredClaim(claim, now());
        const pending = enqueue();
        drive(sessionId, claim, local).catch(() => undefined);
        return await pending;
      }),
  };
}
