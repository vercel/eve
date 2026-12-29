import { context as otelContext, propagation as otelPropagation } from "@opentelemetry/api";
import { isSessionStateEligibleForUpgrade } from "#execution/core/code-upgrade-eligibility.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { CoreControl } from "#execution/core/core-step.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { createActorSliceDriver, type ActorSliceCommit } from "#hosts/fenced/actor-slice-driver.js";
import { createActorPublisher } from "#hosts/fenced/actor-publisher.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession, HarnessStepInput, SettledTurn, StepOutcome } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import {
  aliveDetachedIds,
  detachedContinuations,
  foregroundContinuations,
  storedProjection,
} from "#harness/session-machine/view.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import {
  classifyRecord,
  encodeLineBytes,
  fitLineBytes,
  type CommitLine,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { createEventReader, linesOf } from "#protocol/session-lines.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import {
  activeChannelKeyOf,
  dispatchChannelProgress,
  requireChannelHost,
  type ChannelBatchItem,
} from "#hosts/fenced/actor-channel.js";
import {
  addressDeliveryInput,
  resolveProcessCodeRevision,
  assertContinuationDrivers,
  attachDeliveryIdOnError,
  buildActorReport,
  CANCEL_ANY,
  projectActorCheckpoint,
  shouldRetainActorLease,
  createActorControls,
  createLocalSessionRegistry,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_STEPS_PER_TURN,
  isNonInterruptingControl,
  isSessionEnded,
  observeMailboxForSlice,
  NO_CANCEL,
  planActorSlice,
  registerDeliveryWaiter,
  rejectFailedWaiters,
  settleActiveWaiters,
  settleEndedWaiters,
  takeWaiters,
  type ActorDriveState,
  type ActorOutcome,
  type ActorSlicePlan,
  type BaseLocalSession,
} from "#hosts/fenced/actor-shared.js";
import { walkCauseChain } from "#shared/errors.js";
import { HookNotFoundError, isRunInactive } from "#shared/run-errors.js";
import type {
  ActorAccepted,
  ActorDeliverResult,
  FencedActorConfig,
  FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import type { StoredEventStreamOptions } from "#hosts/fenced/session-lines.js";
import {
  assertChannelBindingMatch,
  canAdmitDuringActiveTurn,
  createInitialSessionRecord,
  deliveryIdOf,
  hasActiveCancel,
  hasAdmittablePendingInput,
  hasTurnPayload,
  hasUndispatchedChannelLines,
  HISTORY_CHUNK_SIZE,
  hydrateHarnessSession,
  isSessionDue,
  isSessionLeaseActive,
  activeTurnOf,
  mergeCancelRequested,
  saveHistoryChunks,
  splitSessionContext,
  type ChannelBindingRecord,
  type ChannelDeliveryMeta,
  type PendingDelivery,
  type SessionAuthRecord,
} from "#hosts/fenced/session-record.js";
import {
  absorb,
  createRunIo,
  queuePrefixOf,
  registerWorldQueueHandler,
  isSuperseded,
  requireFencedWorld,
  TOKEN_PREFIX,
  WORKFLOW_NAME,
  type CreateSessionOptions,
  type Cursor,
  type LineWriter,
  type MailboxEntry,
  type PendingControl,
  type Plan,
  type RunHandle,
  type RunIo,
  type SeedSessionOptions,
  type StreamSeek,
  type WakeInput,
  type WorldIoConfig,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import { projectActiveTurnFromRecord } from "#hosts/fenced/active-turn.js";
import type { WorldPort, WorldQueueOptions, WorldQueueResult } from "./world-port.js";

const log = createLogger("execution.world-actor");

const DEFAULT_HANDOVER_RESERVE_MS = 30_000;
const HANDOVER_DRAIN_POLL_SECONDS = 2;
const MAX_CONSECUTIVE_CUTOFFS = 3;
const MAX_QUEUE_DELAY_SECONDS = 23 * 60 * 60;
const MAX_CAS_RETRIES = 16;
const QUEUE_SEND_ATTEMPTS = 3;
const CUTOFF_POLL_MS = 100;
export const CHILD_CUTOFF_MARGIN_MS = 2 * CUTOFF_POLL_MS;
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);
const NON_BINARY_ENVELOPE_MESSAGE = "Workflow event payload is not a binary eve envelope.";
const text = new TextDecoder();

function isStreamAlreadyClosed(error: unknown): boolean {
  for (const cause of walkCauseChain(error)) {
    if (typeof cause !== "object" || cause === null) continue;
    const record = cause as {
      readonly message?: unknown;
      readonly name?: unknown;
      readonly status?: unknown;
      readonly statusCode?: unknown;
    };
    const message = typeof record.message === "string" ? record.message : "";
    if (message.includes("is already completed")) return true;
    const status = typeof record.status === "number" ? record.status : record.statusCode;
    if (
      status === 409 &&
      (record.name === "StreamError" || message.toLowerCase().includes("stream"))
    ) {
      return true;
    }
  }
  return false;
}

function isNonBinaryEnvelopeError(error: unknown): boolean {
  for (const cause of walkCauseChain(error)) {
    if (cause instanceof Error && cause.message === NON_BINARY_ENVELOPE_MESSAGE) {
      return true;
    }
  }
  return false;
}

export interface WorldActorConfig
  extends Omit<FencedActorConfig, "storage" | "lines">, WorldIoConfig {
  readonly runInRequest?: boolean;
  readonly onShutdown?: (notify: () => void) => (() => void) | void;
  readonly shutdownGraceMs?: number;
  readonly liveProgress?: boolean;
  readonly streamFlushMs?: number;
  readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
  readonly route?: readonly string[];
  readonly agentKey?: string;
  readonly queueConsumerGroup?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onDetachedSettled?: (result: WorldDeliverResult) => Promise<void> | void;
  readonly sessionTimeoutMs?: number;
  readonly extraContinuationDrivers?: readonly ContinuationDriver[];
}

export interface WorldDriveOptions {
  readonly abortSignal?: AbortSignal;
  readonly channelMeta?: ChannelDeliveryMeta;
  readonly createIfMissing?: boolean;
  readonly createSessionOptions?: CreateSessionOptions;
  readonly idempotencyKey?: string;
  readonly onAccepted?: (accepted: ActorAccepted) => void;
  readonly deadlineAt?: number;
  readonly cutoffAt?: number;
  readonly cutoffSignal?: AbortSignal;
  readonly detached?: boolean;
}

export interface WorldDriveLimits {
  readonly cutoffAt?: number;
  readonly deadlineAt?: number;
}

export type WorldDeliverResult = ActorDeliverResult;

export interface WorldQueueMeta {
  readonly invocationStartedAt?: number;
  readonly deliveryCount?: number;
}

export type WorldQueueHandler = (message: unknown, meta: WorldQueueMeta) => Promise<unknown>;

export interface WorldActorRuntime extends FencedActorRuntime {
  deliver(
    sessionId: string,
    input: HarnessStepInput,
    options?: WorldDriveOptions,
  ): Promise<WorldDeliverResult>;
  wake(sessionId: string, options?: WorldDriveOptions): Promise<WorldDeliverResult | undefined>;
  getRecord(sessionId: string): Promise<WorldSessionRecord | undefined>;
  stream(sessionId: string, options?: StoredEventStreamOptions): AsyncIterable<SessionStreamEvent>;
  lines(
    sessionId: string,
    options?: StoredEventStreamOptions,
  ): AsyncIterable<{ readonly seq: number; readonly epoch: number; readonly line: StoredLine }>;
  runIdOf(sessionId: string): Promise<string | undefined>;
  handleQueueMessage(
    message: unknown,
    meta?: WorldQueueMeta,
    options?: WorldDriveOptions,
  ): Promise<unknown>;
  registerQueueHandler(handler?: WorldQueueHandler): boolean;
  history(sessionId: string): Promise<readonly HarnessModelMessage[]>;
  driveLimits(sessionId: string): WorldDriveLimits | undefined;
  bindContinuationAlias(
    sessionId: string,
    token: string,
    createOptions?: CreateSessionOptions,
  ): Promise<void>;
  openSession(sessionId: string, createOptions?: CreateSessionOptions): Promise<string>;
  seedSession(
    sessionId: string,
    record: WorldSessionRecord,
    options?: SeedSessionOptions,
  ): Promise<string>;
  resolveContinuationAlias(token: string): Promise<string | undefined>;
  getStreamTailInfo(
    sessionId: string,
  ): Promise<{ readonly tailIndex: number; readonly version?: string }>;
  emitData(sessionId: string, event: SessionStreamEvent): Promise<void>;
  checkCodeUpgrade(sessionId: string, targetRevision: string): Promise<"upgraded" | "retained">;
  stepsRunning(sessionId: string): number;
}

interface LocalSession extends BaseLocalSession<WorldDeliverResult> {
  activeBindAlias?: (token: string) => Promise<boolean>;
  auth?: SessionAuthRecord;
  channelKey?: string;
  leaseExpiresAt?: number;
  nextLineSeq?: number;
  limits?: WorldDriveLimits;
  state?: WorldSessionRecord["state"];
  readonly inbox: MailboxEntry[];
  flushing?: Promise<void>;
}

interface Claim {
  readonly acquired: boolean;
  readonly appended?: true;
  readonly duplicate?: true;
  readonly ignoredDuplicateId?: string;
  readonly ended?: true;
  readonly queued?: true;
  readonly takeover?: true;
  readonly repair?: true;
  readonly record: WorldSessionRecord;
  readonly handle?: RunHandle;
  readonly cursor?: Cursor;
}

interface Drive {
  readonly claimSignal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly cutoffAt?: number;
  readonly cutoffSignal?: AbortSignal;
  readonly inDelivery?: boolean;
  readonly observedRevision?: string;
  readonly onCodeUpgraded?: (targetRevision: string) => void;
  readonly priority?: "foreground" | "background";
}

interface DriveRun extends ActorDriveState<WorldSessionRecord, WorldDeliverResult, LocalSession> {
  readonly sessionId: string;
  readonly handle: RunHandle;
  readonly drive: Drive;
  readonly leaseLost: AbortController;
  bindAlias?: (token: string) => Promise<boolean>;
  cursor: Cursor;
  committing: Promise<void>;
  takenControl?: PendingControl;
  writer?: LineWriter;
  nextSeq: number;
  cut: boolean;
  handedOver: boolean;
  failed: boolean;
  driving: boolean;
  scheduledWake?: number;
}

const done = <T>(result: T): Plan<T> => ({ kind: "done", result });

export function isWakeInput(value: unknown): value is WakeInput {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { eve?: unknown }).eve === 1 &&
    typeof (value as { sessionId?: unknown }).sessionId === "string"
  );
}

const lineJson = (line: StoredLine) => text.decode(encodeLineBytes(line));

function sameDurableState(before: WorldSessionRecord, after: WorldSessionRecord): boolean {
  const durable = ({
    leaseExpiresAt: _lease,
    stagedLines: _lines,
    streamSeek: _seek,
    updatedAt: _updated,
    ...rest
  }: WorldSessionRecord) => JSON.stringify(rest);
  return durable(before) === durable(after);
}

function advanceStreamSeek(
  current: StreamSeek | undefined,
  candidate: StreamSeek | undefined,
): StreamSeek | undefined {
  if (candidate === undefined) return current;
  if (current === undefined) return candidate;
  if (candidate.seq < current.seq || candidate.chunkIndex < current.chunkIndex) return current;
  if (
    candidate.epoch > current.epoch ||
    candidate.seq > current.seq ||
    candidate.chunkIndex > current.chunkIndex
  ) {
    return candidate;
  }
  return current;
}

const TRACE_CARRIER_SETTER = {
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
};

const TRACE_CARRIER_GETTER = {
  get(carrier: Readonly<Record<string, string>>, key: string): string | undefined {
    return carrier[key];
  },
  keys(carrier: Readonly<Record<string, string>>): string[] {
    return Object.keys(carrier);
  },
};

function captureTraceCarrier(): Readonly<Record<string, string>> | undefined {
  const carrier: Record<string, string> = {};
  try {
    otelPropagation.inject(otelContext.active(), carrier, TRACE_CARRIER_SETTER);
  } catch {
    return undefined;
  }
  return Object.keys(carrier).length > 0 ? carrier : undefined;
}

function withTraceCarrier<T>(
  carrier: Readonly<Record<string, string>> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (carrier === undefined || Object.keys(carrier).length === 0) return fn();
  let restored;
  try {
    restored = otelPropagation.extract(otelContext.active(), carrier, TRACE_CARRIER_GETTER);
  } catch {
    return fn();
  }
  return otelContext.with(restored, fn);
}

const hasPendingControls = (record: WorldSessionRecord): boolean =>
  !isSessionEnded(record) && (record.pendingControls?.length ?? 0) > 0;

const isWorldSessionDue = (record: WorldSessionRecord, at: number): boolean =>
  isSessionDue(record, at) || (!isSessionLeaseActive(record, at) && hasPendingControls(record));

function withoutTakenControl(
  pending: readonly PendingControl[] | undefined,
  taken: PendingControl | undefined,
): readonly PendingControl[] | undefined {
  if (pending === undefined || pending.length === 0 || taken === undefined) return pending;
  const index = taken.id === undefined ? 0 : pending.findIndex((entry) => entry.id === taken.id);
  if (index < 0) return pending;
  const next = [...pending.slice(0, index), ...pending.slice(index + 1)];
  return next.length > 0 ? next : undefined;
}

function isSessionIdleForTimeout(record: WorldSessionRecord): boolean {
  if (isSessionEnded(record)) return false;
  if (
    record.hasRunnableWork === true ||
    record.pendingInputs.length > 0 ||
    (record.pendingControls?.length ?? 0) > 0
  ) {
    return false;
  }
  if (hasActiveCancel(record) || record.reactions?.sessionEnd !== undefined) return false;
  const projection = storedProjection(record.state);
  if (projection.view.session.status === "new") return false;
  if (activeTurnOf(record.state) !== undefined) return false;
  if (openInteractions(projection.view).length > 0) return false;
  if (foregroundContinuations(record.state).length > 0) return false;
  if (aliveDetachedIds(detachedContinuations(record.state)).size > 0) return false;
  return true;
}

function toOutOfBandCommitLine(
  event: SessionStreamEvent,
  fallbackAt: string,
): CommitLine<SessionEvent> {
  const { meta, ...rest } = event;
  return {
    at: meta?.at ?? fallbackAt,
    facts: [rest as SessionEvent],
    outOfBand: true,
  };
}

const earliest = (...times: readonly (number | undefined)[]): number | undefined => {
  const known = times.filter((time): time is number => time !== undefined);
  return known.length === 0 ? undefined : Math.min(...known);
};

export class WorldAgentKeyMismatchError extends Error {
  override readonly name = "WorldAgentKeyMismatchError";
  constructor(sessionId: string) {
    super(
      `Session "${sessionId}" was created under a different agentKey; refusing cross-agent access. A session's agentKey is fixed when the session is created.`,
    );
  }
}

const MAX_VISIBILITY_TIMEOUT_SECONDS = 3600;

const delayUntil = (at: number, from: number) =>
  Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(1, Math.ceil((at - from) / 1000)));

const visibilityDelayUntil = (at: number, from: number) =>
  Math.min(MAX_VISIBILITY_TIMEOUT_SECONDS, delayUntil(at, from));

interface WorldAlarmEntry {
  readonly agentKey?: string;
  readonly sessionId: string;
}

export async function scanWorldAlarmEntries(
  world: WorldPort,
  io: RunIo,
  at: number,
): Promise<WorldAlarmEntry[]> {
  const due: WorldAlarmEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await world.runs.list({
      pagination: { cursor, limit: 100 },
      resolveData: "none",
      workflowName: WORKFLOW_NAME,
    });
    for (const run of page.data) {
      const token = run.startHook?.token;
      if (token === undefined || !token.startsWith(TOKEN_PREFIX)) continue;
      const sessionId = token.slice(TOKEN_PREFIX.length);
      try {
        const handle = (await io.adopt(sessionId, run))!;
        const { record } = await io.load(handle);
        if (
          record !== undefined &&
          (!isSessionEnded(record) || hasUndispatchedChannelLines(record)) &&
          isWorldSessionDue(record, at)
        ) {
          due.push({
            ...(record.agentKey !== undefined && { agentKey: record.agentKey }),
            sessionId,
          });
        }
      } catch (error) {
        log.warn("skipped an unreadable session run while scanning alarms", {
          error,
          runId: run.runId,
        });
      }
    }
    cursor = page.hasMore && page.cursor !== null ? page.cursor : undefined;
  } while (cursor !== undefined);
  return due;
}

export function createWorldActorRuntime(config: WorldActorConfig): WorldActorRuntime {
  const specVersion = requireFencedWorld(config.world);
  const { world } = config;
  const {
    claimed,
    forget,
    get: getLocal,
  } = createLocalSessionRegistry<LocalSession>(() => ({
    cancelling: NO_CANCEL,
    claims: 0,
    controls: [],
    driving: 0,
    inbox: [],
    waiters: new Map(),
  }));
  const io = createRunIo(
    { ...config, isSessionPinned: (sessionId) => (getLocal(sessionId)?.driving ?? 0) > 0 },
    specVersion,
  );
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const reserveMs = config.handoverReserveMs ?? DEFAULT_HANDOVER_RESERVE_MS;
  const runInRequest = config.runInRequest ?? true;
  const liveProgress = config.liveProgress ?? true;
  const now = config.now ?? (() => Date.now());
  const sessionTimeoutMs =
    config.sessionTimeoutMs !== undefined && config.sessionTimeoutMs > 0
      ? config.sessionTimeoutMs
      : undefined;
  const baseContinuations = config.continuations ?? [createResumableToolDriver({ now })];
  const continuations =
    config.extraContinuationDrivers === undefined || config.extraContinuationDrivers.length === 0
      ? baseContinuations
      : [
          ...baseContinuations,
          ...config.extraContinuationDrivers.filter(
            (driver) => !baseContinuations.some((existing) => existing.kind === driver.kind),
          ),
        ];
  const codeRevision = config.codeRevision ?? config.deploymentId;
  const effectiveConfig =
    continuations === config.continuations && codeRevision === config.codeRevision
      ? config
      : {
          ...config,
          ...(codeRevision !== undefined && { codeRevision }),
          continuations,
        };
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const route = config.route ?? [];
  const { agentKey } = config;
  const verifiedRunIds = new Set<string>();
  const markVerifiedRun = (runId: string) => {
    verifiedRunIds.delete(runId);
    verifiedRunIds.add(runId);
    if (verifiedRunIds.size > 4096) {
      const oldest = verifiedRunIds.keys().next().value;
      if (oldest !== undefined) verifiedRunIds.delete(oldest);
    }
  };

  const assertAgentKey = (record: WorldSessionRecord | undefined, runId?: string) => {
    if (record === undefined) return;
    if (record.agentKey === agentKey) {
      if (runId !== undefined) markVerifiedRun(runId);
      return;
    }
    throw new WorldAgentKeyMismatchError(record.sessionId);
  };

  const initialRecord = (
    sessionId: string,
    ts: number,
    explicitRootSessionId?: string,
    initialContext?: Readonly<Record<string, unknown>>,
  ): WorldSessionRecord => {
    const rootSessionId = explicitRootSessionId ?? config.rootSessionIdOf?.(sessionId);
    const contextSlice =
      initialContext !== undefined ? splitSessionContext(initialContext) : undefined;
    return {
      ...createInitialSessionRecord(sessionId, ts),
      ...contextSlice,
      ...(rootSessionId !== undefined && { rootSessionId }),
      ...(agentKey !== undefined && { agentKey }),
    };
  };

  const hydrate = (handle: RunHandle, record: WorldSessionRecord): Promise<HarnessSession> => {
    const rootSessionId = record.rootSessionId ?? config.rootSessionIdOf?.(record.sessionId);
    return hydrateHarnessSession(
      handle.chunks,
      rootSessionId !== undefined && record.rootSessionId === undefined
        ? { ...record, rootSessionId }
        : record,
      record.historyTail,
    );
  };

  const deadlinesFrom = (startedAt: number): Pick<Drive, "cutoffAt" | "deadlineAt"> =>
    config.maxDurationMs === undefined
      ? {}
      : {
          cutoffAt: startedAt + config.maxDurationMs - Math.ceil(reserveMs / 3),
          deadlineAt: startedAt + config.maxDurationMs - reserveMs,
        };

  const runtimeDeadline = async (): Promise<WorldDriveLimits | undefined> => {
    const at = await world.getRuntimeDeadline?.().catch(() => undefined);
    if (at === undefined) return undefined;
    const end = at.getTime();
    return { cutoffAt: end - Math.ceil(reserveMs / 3), deadlineAt: end - reserveMs };
  };

  const claimOf = (
    handle: RunHandle,
    outcome: {
      readonly result: Claim | undefined;
      readonly written?: { cursor: Cursor; record: WorldSessionRecord };
    },
  ): Claim | undefined => {
    if (outcome.result === undefined) return undefined;
    markVerifiedRun(handle.runId);
    return outcome.written === undefined
      ? { ...outcome.result, handle }
      : {
          ...outcome.result,
          cursor: outcome.written.cursor,
          handle,
          record: outcome.written.record,
        };
  };

  const leaseFor = (
    handle: RunHandle,
    current: WorldSessionRecord,
    ts: number,
  ): WorldSessionRecord => {
    const isTakeover = current.ownerId !== undefined || current.linesDirty === true;
    const streamSeek = isTakeover
      ? current.streamSeek
      : advanceStreamSeek(current.streamSeek, io.confirmedSeek(handle, current.fence));
    return {
      ...current,
      ...(agentKey !== undefined && { agentKey }),
      fence: current.fence + 1,
      leaseExpiresAt: ts + leaseMs,
      ownerId,
      ...(streamSeek !== undefined && { streamSeek }),
      updatedAt: ts,
    };
  };

  const takeoverOf = (current: WorldSessionRecord) =>
    current.ownerId !== undefined || current.linesDirty === true ? { takeover: true as const } : {};

  const hasUnpublishedLines = (handle: RunHandle, record: WorldSessionRecord): boolean => {
    if (record.linesDirty === true) return true;
    if ((record.stagedLines?.length ?? 0) === 0) return false;
    const target = record.nextLineSeq ?? 0;
    if ((record.streamSeek?.seq ?? 0) >= target) return false;
    const localConfirmed = io.confirmedSeek(handle, record.fence);
    return localConfirmed === undefined || localConfirmed.seq < target;
  };

  async function acquireOrEnqueue(
    sessionId: string,
    input?: PendingDelivery,
    cancel?: true | string,
    alreadyPosted = false,
    onlyIfDue = false,
    existingHandle?: RunHandle,
    createOptions?: CreateSessionOptions,
  ): Promise<Claim | undefined> {
    const handle = existingHandle ?? (await io.open(sessionId, input !== undefined, createOptions));
    if (handle === undefined) return undefined;
    const id = deliveryIdOf(input);
    let posted = alreadyPosted;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const outcome = await io.cas<Claim | "post" | undefined>(handle, async (existing) => {
        if (existing === undefined && input === undefined) return done(undefined);
        assertAgentKey(existing);
        assertChannelBindingMatch(existing, input?.channelMeta);
        if (
          existing !== undefined &&
          isSessionEnded(existing) &&
          !(input === undefined && cancel === undefined && hasUndispatchedChannelLines(existing))
        ) {
          return done({ acquired: false, ended: true, record: existing });
        }
        const ts = now();
        const current =
          existing ??
          initialRecord(sessionId, ts, createOptions?.rootSessionId, createOptions?.initialContext);
        const active = isSessionLeaseActive(current, ts);
        const ik = input?.idempotencyKey !== undefined ? `ik:${input.idempotencyKey}` : undefined;
        const queuedById =
          id !== undefined && current.pendingInputs.some((pending) => deliveryIdOf(pending) === id);
        const queuedByKey =
          ik !== undefined &&
          current.pendingInputs.some(
            (pending) =>
              pending.idempotencyKey !== undefined && `ik:${pending.idempotencyKey}` === ik,
          );
        const deliveredById = id !== undefined && current.deliveredIds?.includes(id) === true;
        const deliveredByKey = ik !== undefined && current.deliveredIds?.includes(ik) === true;
        const queued = queuedById || queuedByKey;
        const delivered = deliveredById || deliveredByKey;
        if (delivered || (!posted && queued && active)) {
          const ignoredDuplicateId =
            !deliveredById && !queuedById && (deliveredByKey || queuedByKey) && id !== undefined
              ? id
              : undefined;
          return done({
            acquired: false,
            ...(!posted && { duplicate: true as const }),
            ...(ignoredDuplicateId !== undefined && { ignoredDuplicateId }),
            record: current,
          });
        }
        const appended = input !== undefined && !queued;
        const pendingInputs = appended ? [...current.pendingInputs, input] : current.pendingInputs;
        const recordTurnId = cancel === undefined ? undefined : activeTurnOf(current.state);
        if (
          typeof cancel === "string" &&
          recordTurnId !== cancel &&
          (!active || recordTurnId !== undefined)
        )
          return done({ acquired: false, record: current });
        if (active) {
          const nextCancel = mergeCancelRequested(current.cancelRequested, cancel, recordTurnId);
          const requestCancel =
            cancel !== undefined &&
            (current.ownerId !== ownerId || (getLocal(sessionId)?.driving ?? 0) === 0) &&
            nextCancel !== current.cancelRequested;
          if (appended || requestCancel) return done("post");
          return done({
            acquired: false,
            record: { ...current, pendingInputs },
          });
        }

        const repair = onlyIfDue && !isWorldSessionDue(current, ts);
        if (
          repair &&
          (!hasUnpublishedLines(handle, current) ||
            (!current.linesDirty &&
              (await io.publishedThrough(handle, current.fence, current.nextLineSeq ?? 0))))
        ) {
          if (io.hasPendingFinalHooks(handle)) {
            const { handoverDrainUntil: _cleared, ...cleared } = current;
            const nextRecord: WorldSessionRecord = { ...cleared, updatedAt: ts };
            return {
              kind: "write",
              record: nextRecord,
              result: { acquired: false, record: nextRecord },
            };
          }
          return done({ acquired: false, record: current });
        }
        const record = leaseFor(handle, { ...current, pendingInputs }, ts);
        return {
          kind: "write",
          record,
          result: {
            acquired: true,
            ...((appended || posted) && { appended: true as const }),
            record,
            ...(repair ? { takeover: true as const, repair: true as const } : takeoverOf(current)),
          },
        };
      });
      if (outcome.result !== "post") {
        return claimOf(handle, { result: outcome.result, written: outcome.written });
      }
      await io.post(
        handle,
        input === undefined
          ? { kind: "cancel", ...(typeof cancel === "string" && { turnId: cancel }) }
          : { input, kind: "input" },
        id,
      );
      posted = true;
    }
    throw new Error(`Failed to enqueue into WorldActor session "${sessionId}".`);
  }

  async function acquireForControl(sessionId: string, control?: CoreControl): Promise<Claim> {
    const handle = (await io.open(sessionId, true))!;
    let posted = false;
    let controlId: string | undefined;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const outcome = await io.cas<Claim | "post">(handle, (existing) => {
        assertAgentKey(existing);
        if (existing !== undefined && isSessionEnded(existing)) {
          return done({ acquired: false, ended: true, record: existing });
        }
        const ts = now();
        const current = existing ?? initialRecord(sessionId, ts);
        if (isSessionLeaseActive(current, ts)) {
          if (control !== undefined && !posted) return done("post");
          return done({
            acquired: false,
            ...(posted && { queued: true as const }),
            record: current,
          });
        }
        if (posted) {
          const stillPending =
            controlId !== undefined &&
            current.pendingControls?.some((entry) => entry.id === controlId) === true;
          if (!stillPending) {
            return done({ acquired: false, record: current });
          }
          const remaining = withoutTakenControl(current.pendingControls, {
            control: control!,
            id: controlId,
          });
          const { pendingControls: _dropped, ...rest } = current;
          const cleaned: WorldSessionRecord = {
            ...rest,
            ...(remaining !== undefined && { pendingControls: remaining }),
          };
          const record = leaseFor(handle, cleaned, ts);
          return {
            kind: "write",
            record,
            result: { acquired: true, record, ...takeoverOf(current) },
          };
        }
        const record = leaseFor(handle, current, ts);
        return {
          kind: "write",
          record,
          result: { acquired: true, record, ...takeoverOf(current) },
        };
      });
      if (outcome.result !== "post") {
        const claim = claimOf(handle, { result: outcome.result, written: outcome.written })!;
        if (claim.queued === true) {
          await enqueueQuietly(handle, wakeInput(sessionId, "drive"), {});
        }
        return claim;
      }
      controlId ??= `ctrl_${crypto.randomUUID()}`;
      const entry: MailboxEntry = { control: control!, controlId, kind: "control" };
      await io.post(handle, entry, controlId);
      const local = getLocal(sessionId);
      if (local !== undefined && local.driving > 0) {
        local.inbox.push(entry);
        if (!isNonInterruptingControl(control)) {
          local.cancelling = CANCEL_ANY;
          local.slice?.abort();
        }
      }
      posted = true;
    }
    throw new Error(`Failed to enqueue control into WorldActor session "${sessionId}".`);
  }

  const report = (record: WorldSessionRecord, queuedOnly: boolean, outcome?: ActorOutcome) =>
    buildActorReport(record, queuedOnly, now(), outcome);

  const controls = createActorControls(
    claimed,
    forget,
    now,
    acquireForControl,
    (id, turnId) => acquireOrEnqueue(id, undefined, turnId ?? true),
    (id, claim, local) =>
      runtimeDeadline().then((runtime) =>
        driveInRequest(id, claim, local, driveOptions(undefined, now(), runtime)),
      ),
  );

  const wakeInput = (
    sessionId: string,
    reason: WakeInput["reason"],
    wakeAt?: number,
  ): WakeInput => {
    const traceCarrier = captureTraceCarrier();
    return {
      eve: 1,
      reason,
      sessionId,
      ...(agentKey !== undefined && { agentKey }),
      ...(route.length > 0 && { route }),
      ...(traceCarrier !== undefined && { traceCarrier }),
      ...(wakeAt !== undefined && { wakeAt }),
    };
  };

  const enqueueStrict = async (
    handle: RunHandle,
    input: WakeInput,
    options: Parameters<typeof io.enqueue>[2],
  ): Promise<WorldQueueResult> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await io.enqueue(handle, input, options);
      } catch (error) {
        if (attempt >= QUEUE_SEND_ATTEMPTS) throw error;
      }
    }
  };

  const enqueueQuietly = async (
    handle: RunHandle,
    input: WakeInput,
    options: Parameters<typeof io.enqueue>[2],
  ): Promise<WorldQueueResult | undefined> => {
    try {
      return await enqueueStrict(handle, input, options);
    } catch (error) {
      log.warn("a WorldActor queue send failed", {
        error,
        reason: input.reason,
        sessionId: input.sessionId,
      });
      return undefined;
    }
  };

  async function openWriter(handle: RunHandle, claim: Claim, isLeaseExpired: () => boolean) {
    const { record } = claim;
    const pending = record.stagedLines ?? [];
    const target = record.nextLineSeq ?? 0;
    const priorFence = record.fence - 1;
    let initialSeek = io.confirmedSeek(handle, priorFence) ?? record.streamSeek;
    if (!claim.takeover && target > 0 && initialSeek?.seq !== target) {
      initialSeek = await io.publishedThrough(handle, priorFence, target);
    }
    if (claim.takeover || (target > 0 && initialSeek === undefined)) {
      io.invalidateLocalFeed(handle);
      const { next, chunkIndex } = await io.fenceStream(handle, record.fence);
      initialSeek = { chunkIndex, epoch: record.fence, seq: next };
    } else {
      io.beginLocalFeed(handle, record.fence, target);
    }
    const start = initialSeek?.seq ?? 0;
    const allocated = Math.max(target, start);
    const startChunkIndex = initialSeek?.chunkIndex ?? 0;
    const writer = io.createLineWriter(handle, record.fence, start, startChunkIndex, {
      flushMs: config.streamFlushMs,
      initialSeek,
      isLeaseExpired,
    });
    const covered = new Set(pending.map(({ seq }) => seq));
    for (let seq = start; seq < allocated; seq += 1) {
      if (!covered.has(seq)) writer.put(seq, undefined);
    }
    for (const { line, seq } of pending) writer.put(seq, lineJson(line));
    return { allocated, start, writer };
  }

  const lostLease = (run: DriveRun) =>
    new Error(`Lost WorldActor lease for session "${run.sessionId}" at fence ${run.fence}.`);

  const stopDriving = (run: DriveRun) => {
    if (!run.driving) return;
    if (run.bindAlias !== undefined && run.local.activeBindAlias === run.bindAlias) {
      run.local.activeBindAlias = undefined;
    }
    run.local.driving -= 1;
    run.driving = false;
  };

  function leaseControl(run: DriveRun) {
    const { fence, handle, local, sessionId } = run;
    let writing: Promise<unknown> = Promise.resolve();

    const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = writing.then(fn, fn);
      writing = next.catch(() => undefined);
      return next;
    };

    const observeMailbox = (latest: WorldSessionRecord) => {
      observeMailboxForSlice(run, latest);
      if (
        local.fence === fence &&
        local.slice !== undefined &&
        latest.pendingControls?.some((entry) => !isNonInterruptingControl(entry.control)) === true
      ) {
        local.cancelling = CANCEL_ANY;
        local.slice.abort();
      }
    };

    const writeOwned = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      try {
        const written = await io.write(handle, run.cursor, next);
        run.cursor = written.cursor;
        return absorbEntries(sessionId, written.cursor.stored ?? next, written.foreign);
      } catch (error) {
        if (!isSuperseded(error)) throw error;
        run.leaseLost.abort();
        run.writer?.stop();
        io.invalidateLocalFeed(handle);
        throw lostLease(run);
      }
    };

    const release = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      const late = absorbEntries(sessionId, next, local.inbox.splice(0));
      if (
        next.ownerId !== undefined ||
        isSessionEnded(next) ||
        (!hasAdmittablePendingInput(late) && !hasActiveCancel(late) && !hasPendingControls(late))
      ) {
        return late;
      }
      return writeOwned({
        ...late,
        leaseExpiresAt: now() + leaseMs,
        ownerId,
        updatedAt: now(),
      }).catch(() => late);
    };

    const heartbeat = setInterval(
      () => {
        void serialized(async () => {
          if (
            run.record.ownerId !== ownerId ||
            run.leaseLost.signal.aborted ||
            run.cut ||
            run.handedOver ||
            run.failed
          )
            return;
          const slice = local.slice;
          run.record = await writeOwned({ ...run.record, leaseExpiresAt: now() + leaseMs });
          local.leaseExpiresAt = run.record.leaseExpiresAt;
          if (local.fence === fence && slice !== undefined && local.slice === slice) {
            observeMailbox(run.record);
          }
        }).catch((error: unknown) => {
          log.warn("a lease heartbeat failed", { error, fence, sessionId });
        });
      },
      leaseMs >= 30_000
        ? Math.max(15_000, Math.floor(leaseMs * 0.5))
        : Math.max(5, Math.floor(leaseMs / 3)),
    );
    heartbeat.unref?.();

    const cutoff = () => {
      let cutNow!: () => void;
      const reached = new Promise<"cut">((resolve) => (cutNow = () => resolve("cut")));
      const { cutoffAt, cutoffSignal } = run.drive;
      const timer =
        cutoffAt === undefined
          ? undefined
          : setInterval(() => {
              if (now() >= cutoffAt) cutNow();
            }, CUTOFF_POLL_MS);
      timer?.unref?.();
      if (cutoffSignal?.aborted === true || (cutoffAt !== undefined && now() >= cutoffAt)) {
        cutNow();
      }
      cutoffSignal?.addEventListener("abort", cutNow, { once: true });
      return {
        dispose() {
          if (timer !== undefined) clearInterval(timer);
          cutoffSignal?.removeEventListener("abort", cutNow);
        },
        reached,
      };
    };

    return {
      cutoff,
      observeMailbox,
      release,
      serialized,
      stop: () => clearInterval(heartbeat),
      writeOwned,
    };
  }

  type Lease = ReturnType<typeof leaseControl>;

  function waiterSettlement(run: DriveRun) {
    const { fence, local } = run;
    const resolveTaken = (id: string, result: WorldDeliverResult) => {
      for (const waiter of takeWaiters(local, id, fence)) waiter.resolve(result);
    };

    return {
      settle: (exit: StepOutcome, final: boolean) => settleActiveWaiters(run, exit, final, now()),
      settleEnded: (outcome: StepOutcome) => settleEndedWaiters(run, outcome, now()),
      settleHandover(exit: StepOutcome): WorldDeliverResult {
        for (const id of run.takenIds) {
          resolveTaken(id, report(run.record, false, { deliveryId: id, exit, handover: true }));
        }
        for (const id of local.waiters.keys()) {
          resolveTaken(id, report(run.record, true, { deliveryId: id, handover: true }));
        }
        if (local.fence === fence) {
          for (const pending of local.controls.splice(0)) {
            pending.resolve(report(run.record, false, { exit, handover: true }));
          }
        }
        return report(run.record, false, { exit, handover: true });
      },
      rejectFailed: (error: unknown) => rejectFailedWaiters(run, error, now()),
    };
  }

  type Settlement = ReturnType<typeof waiterSettlement>;

  function wakeScheduler(run: DriveRun, lease: Lease, settlement: Settlement) {
    const { drive, handle, local, sessionId } = run;

    const scheduleAlarm = async (written: WorldSessionRecord, strict = false): Promise<boolean> => {
      const at = written.wakeAt;
      if (at === undefined || isSessionEnded(written)) return true;
      if (at === run.scheduledWake) return true;
      const opts = {
        delaySeconds: delayUntil(at, now()),
        idempotencyKey: `wake:${handle.runId}:${at}`,
      };
      if (strict) {
        await io.enqueue(handle, wakeInput(sessionId, "alarm", at), opts);
        run.scheduledWake = at;
        return true;
      }
      const sent = await enqueueQuietly(handle, wakeInput(sessionId, "alarm", at), opts);
      if (sent !== undefined) {
        run.scheduledWake = at;
        return true;
      }
      return false;
    };

    const handOver = async (
      exit: StepOutcome,
      reason: "cutoff" | "deadline",
    ): Promise<WorldDeliverResult> => {
      run.handedOver = true;
      await run.committing.catch(() => undefined);
      const flushed = await run.writer!.flush().then(
        () => true,
        () => false,
      );
      run.writer!.stop();
      if (reason === "cutoff" || !flushed) io.invalidateLocalFeed(handle);
      run.record = await lease.serialized(() =>
        lease.writeOwned({
          ...absorbEntries(sessionId, run.record, local.inbox.splice(0)),
          ...(reason === "cutoff" && {
            consecutiveCutoffs: (run.record.consecutiveCutoffs ?? 0) + 1,
            hasRunnableWork: true as const,
          }),
          leaseExpiresAt: undefined,
          ...((reason === "cutoff" || !flushed) && { linesDirty: true as const }),
          nextLineSeq: run.nextSeq,
          ownerId: undefined,
          updatedAt: now(),
        }),
      );
      stopDriving(run);
      if (!drive.inDelivery) {
        await enqueueQuietly(handle, wakeInput(sessionId, "handover"), { delaySeconds: 0 });
      }
      return settlement.settleHandover(exit);
    };

    const abandon = async (error: unknown) => {
      stopDriving(run);
      run.writer?.stop();
      io.invalidateLocalFeed(handle);
      run.failed = true;
      if (local.driving === 0) local.slice = local.steering = undefined;
      settlement.rejectFailed(error);
      await run.committing.catch(() => undefined);
      await lease
        .serialized(async () => {
          if (!run.leaseLost.signal.aborted && !run.cut && run.record.ownerId === ownerId) {
            await io.write(handle, run.cursor, {
              ...absorbEntries(sessionId, run.record, local.inbox.splice(0)),
              leaseExpiresAt: undefined,
              linesDirty: true,
              nextLineSeq: Math.max(run.nextSeq, run.record.nextLineSeq ?? 0),
              ownerId: undefined,
              updatedAt: now(),
            });
          }
        })
        .catch(() => undefined);
    };

    const finish = async () => {
      await run.committing.catch(() => undefined);
      const { record } = run;
      if (
        !isSessionEnded(record) &&
        record.wakeAt !== undefined &&
        record.wakeAt !== run.scheduledWake
      ) {
        await scheduleAlarm(record);
      }
      const abnormal = run.failed || run.leaseLost.signal.aborted;
      const owesWake =
        !run.handedOver &&
        !(run.failed && drive.inDelivery === true) &&
        !isSessionEnded(record) &&
        (abnormal ||
          (record.ownerId === undefined &&
            (record.pendingInputs.length > 0 ||
              hasPendingControls(record) ||
              record.hasRunnableWork === true ||
              hasActiveCancel(record) ||
              hasUnpublishedLines(handle, record) ||
              (record.wakeAt !== undefined && record.wakeAt !== run.scheduledWake))));
      if (owesWake) {
        await enqueueQuietly(handle, wakeInput(sessionId, "backstop"), {
          delaySeconds: abnormal ? Math.max(1, Math.ceil(leaseMs / 1000)) : 0,
        });
      }
      stopDriving(run);
      if (local.driving === 0) {
        local.activeTurnId = undefined;
        local.channelKey = undefined;
        local.limits = undefined;
        local.nextLineSeq = undefined;
      }
      if (local.driving === 0 && local.controls.length > 0) {
        controls.redrive(sessionId, local);
      } else {
        forget(sessionId, local);
      }
    };

    return { abandon, finish, handOver, scheduleAlarm };
  }

  type Scheduler = ReturnType<typeof wakeScheduler>;

  function sliceStream(run: DriveRun, lease: Lease, scheduler: Scheduler) {
    const { fence, handle, local, sessionId } = run;
    async function commitChannel(channel: ChannelBindingRecord, entry?: ActorSliceCommit) {
      await lease.serialized(async () => {
        if (run.leaseLost.signal.aborted || run.cut) throw lostLease(run);
        const latest = absorbEntries(sessionId, run.record, local.inbox.splice(0));
        const keep =
          entry?.sliceEnd === false ||
          shouldRetainActorLease(latest, {
            forceRelease: entry?.forceRelease,
            hasControls: local.controls.length > 0 || hasPendingControls(latest),
          });
        const updatedAt = now();
        const baseWakeAt =
          latest.wakeAt !== undefined &&
          latest.wakeAt === latest.channel?.statusKeepalive?.nextRefreshAt
            ? latest.idleTimeoutAt
            : latest.wakeAt;
        const wakeAt = isSessionEnded(latest)
          ? undefined
          : earliest(baseWakeAt, channel.statusKeepalive?.nextRefreshAt);
        run.record = await lease.release(
          await lease.writeOwned({
            ...latest,
            channel,
            updatedAt,
            wakeAt,
            leaseExpiresAt: keep ? updatedAt + leaseMs : undefined,
            ownerId: keep ? ownerId : undefined,
          }),
        );
        local.channelKey = run.record.channel?.channelKey ?? local.channelKey;
        lease.observeMailbox(run.record);
      });
    }
    async function finalizeRelease(ended: boolean, afterRelease?: Promise<void>) {
      const flush = run.writer!.flush();
      const flushing = flush.catch((error: unknown) => {
        log.warn("a released session's stream lines are still unwritten", { error, sessionId });
      });
      local.flushing = afterRelease
        ? Promise.all([flushing, afterRelease.catch(() => undefined)]).then(() => undefined)
        : flushing;
      stopDriving(run);
      await scheduler.scheduleAlarm(run.record);
      if (ended) {
        await flush;
        await world.streams.close(handle.runId, handle.streamName);
        io.endLocalFeed(handle, fence, true);
        const sessionView = storedProjection(run.record.state).view.session;
        const status = sessionView.outcome === "failed" ? "failed" : "completed";
        await io
          .completeRun(
            handle,
            status,
            status === "failed" ? (sessionView.error ?? "Session failed") : undefined,
          )
          .catch((error: unknown) => {
            log.warn("failed to emit terminal World run completion event", {
              error,
              runId: handle.runId,
              sessionId,
              status,
            });
          });
      }
      return { flushing };
    }
    const publisher = createActorPublisher({
      sessionId,
      now,
      onEvent: config.onEvent,
      log,
      progress:
        liveProgress || config.channelHost?.dispatchProgress !== undefined
          ? {
              kind: liveProgress ? "stored" : "ephemeral",
              emit(progress) {
                if (liveProgress) {
                  const fitted = fitLineBytes({ $eve: "progress", progress });
                  if (fitted !== undefined)
                    run.writer!.put(run.nextSeq, text.decode(fitted.bytes), false);
                }
                return dispatchChannelProgress(config.channelHost, log, {
                  drive: run,
                  event: progress,
                  nextLineSeq: run.nextSeq,
                  record: run.record,
                  sessionId,
                });
              },
            }
          : undefined,
    });
    const commit = (entry: ActorSliceCommit): Promise<void> => {
      const { snapshot, sliceEnd } = entry;
      if (run.cut) return Promise.reject(lostLease(run));
      const flushed = publisher.take();
      const facts = flushed.flatMap((item) => (item.progress ? [] : item.publication));
      const ts = now();
      const first = run.nextSeq;
      const staged: { readonly line: StoredLine; readonly seq: number }[] = [];
      const channelItems: ChannelBatchItem[] | undefined =
        activeChannelKeyOf(run.record, run.taken?.channelMeta?.channelKey) === undefined
          ? undefined
          : [];
      for (const item of flushed) {
        if (item.progress) {
          if (liveProgress) {
            const fitted = fitLineBytes({ progress: item.publication });
            if (fitted !== undefined)
              staged.push({ line: fitted.line, seq: first + staged.length });
          }
          channelItems?.push({
            event: item.publication,
            kind: "progress",
            nextLineSeq: first + staged.length,
          });
          continue;
        }
        for (const raw of linesOf(item.publication, new Date(item.at).toISOString())) {
          const fitted = fitLineBytes(raw);
          if (fitted === undefined) continue;
          const seq = first + staged.length;
          staged.push({ line: fitted.line, seq });
          channelItems?.push({ kind: "line", line: fitted.line, seq });
        }
      }
      run.nextSeq = first + staged.length;
      const throughSeq = run.nextSeq - 1;
      run.committing = run.committing.then(async () => {
        if (run.leaseLost.signal.aborted || run.cut) throw lostLease(run);
        const previous = run.record;
        const { history } = snapshot.session;
        const sealed = history.length - (history.length % HISTORY_CHUNK_SIZE);
        const historyChunkIds = await saveHistoryChunks(
          handle.chunks,
          sessionId,
          history.slice(0, sealed),
          previous.historyChunkIds,
        );
        const { ended, needChannelDispatch } = await lease.serialized(async () => {
          if (run.leaseLost.signal.aborted || run.cut) throw lostLease(run);
          const latest = absorbEntries(sessionId, run.record, local.inbox.splice(0));
          const activeChannelKey = activeChannelKeyOf(latest, run.taken?.channelMeta?.channelKey);
          const hasChannelWork = activeChannelKey !== undefined;
          if (hasChannelWork) requireChannelHost(config.channelHost, sessionId);
          const dispatch =
            hasChannelWork &&
            ((channelItems?.length ?? 0) > 0 ||
              sliceEnd ||
              (latest.channel !== undefined && latest.channel.dispatchedSeq < throughSeq));
          const nextPendingControls =
            storedProjection(snapshot.session.state).view.session.status === "ended"
              ? undefined
              : withoutTakenControl(latest.pendingControls, run.takenControl);
          const checkpoint = projectActorCheckpoint(latest, {
            ...entry,
            facts,
            firstSeq: first,
            hasControls: local.controls.length > 0 || (nextPendingControls?.length ?? 0) > 0,
            historyChunkIds,
            holdLeaseForChannel: dispatch,
            leaseMs,
            now: ts,
            ownerId,
            taken: run.taken,
          });
          const sessionEnded = isSessionEnded(checkpoint);
          local.auth = checkpoint.auth;
          local.state = checkpoint.state;
          const confirmedBefore = run.writer!.confirmed();
          const earliestStaged =
            latest.stagedLines?.find(({ seq }) => seq >= confirmedBefore)?.seq ?? first;
          if (checkpoint.ownerId === undefined && confirmedBefore < earliestStaged) {
            await run.writer!.flush();
          }
          const confirmed = run.writer!.confirmed();
          const streamSeek = advanceStreamSeek(latest.streamSeek, run.writer!.confirmedSeek());
          const stagedLines = [
            ...(latest.stagedLines?.filter(({ seq }) => seq >= confirmed && seq < first) ?? []),
            ...staged.filter(({ seq }) => seq >= confirmed),
          ];
          const idleTimeoutAt =
            sliceEnd &&
            sessionTimeoutMs !== undefined &&
            nextPendingControls === undefined &&
            isSessionIdleForTimeout(checkpoint)
              ? run.taken !== undefined || facts.length > 0 || latest.idleTimeoutAt === undefined
                ? ts + sessionTimeoutMs
                : latest.idleTimeoutAt
              : undefined;
          const nextWakeAt = sessionEnded ? undefined : earliest(checkpoint.wakeAt, idleTimeoutAt);
          const handoverDrainUntil =
            !sessionEnded &&
            latest.handoverDrainUntil !== undefined &&
            latest.handoverDrainUntil > ts &&
            !io.isHandoverFinalized(handle)
              ? latest.handoverDrainUntil
              : undefined;
          const next: WorldSessionRecord = {
            ...checkpoint,
            agentKey: latest.agentKey,
            consecutiveCutoffs: sliceEnd ? undefined : latest.consecutiveCutoffs,
            handoverDrainUntil,
            historyTail: sealed < history.length ? history.slice(sealed) : undefined,
            idleTimeoutAt,
            nextLineSeq: throughSeq + 1,
            ...(nextPendingControls !== undefined && { pendingControls: nextPendingControls }),
            stagedLines: stagedLines.length > 0 ? stagedLines : undefined,
            streamSeek,
            wakeAt: nextWakeAt,
          };
          const unchanged = staged.length === 0 && sameDurableState(latest, next);
          if (!sessionEnded && next.wakeAt !== undefined) await scheduler.scheduleAlarm(next, true);
          const written = unchanged ? latest : await lease.writeOwned(next);
          run.record = dispatch ? written : await lease.release(written);
          local.leaseExpiresAt = run.record.leaseExpiresAt;
          local.channelKey = run.record.channel?.channelKey ?? local.channelKey;
          local.nextLineSeq = run.record.nextLineSeq ?? local.nextLineSeq;
          lease.observeMailbox(run.record);
          run.taken = undefined;
          run.takenControl = undefined;
          for (const { line, seq } of staged) run.writer!.put(seq, lineJson(line));
          return { ended: sessionEnded, needChannelDispatch: dispatch };
        });
        if (
          needChannelDispatch &&
          run.record.channel !== undefined &&
          run.record.channel.retired !== true
        ) {
          const updatedChannel = await config.channelHost!.dispatchCommitted({
            beforeView: storedProjection(previous.state).view,
            binding: run.record.channel,
            drive: run,
            ended,
            items: channelItems ?? [],
            sessionId,
            sliceEnd,
            throughSeq,
          });
          await commitChannel(updatedChannel, entry);
        }
        if (run.record.ownerId !== ownerId) {
          const observed = publisher.committed(flushed, previous, snapshot);
          const released = await finalizeRelease(ended, observed).finally(async () => {
            await observed;
          });
          await released.flushing;
        } else {
          await publisher.committed(flushed, previous, snapshot);
        }
      });
      return run.committing;
    };

    return { publisher, commit, commitChannel, finalizeRelease };
  }

  function planSlice(run: DriveRun, session: HarnessSession): ActorSlicePlan {
    run.record = absorbEntries(run.sessionId, run.record, run.local.inbox.splice(0));
    run.takenControl = undefined;
    if (run.local.controls.length === 0 && hasPendingControls(run.record)) {
      run.takenControl = run.record.pendingControls![0]!;
      return planActorSlice(run, session, maxStepsPerTurn, undefined, run.takenControl.control);
    }
    if (
      sessionTimeoutMs !== undefined &&
      run.record.idleTimeoutAt !== undefined &&
      now() >= run.record.idleTimeoutAt &&
      run.local.controls.length === 0 &&
      isSessionIdleForTimeout(run.record)
    ) {
      run.activeControl = undefined;
      run.taken = undefined;
      run.local.activeTurnId = undefined;
      run.local.cancelling = NO_CANCEL;
      run.knownInputs = new Set(run.record.pendingInputs.map(deliveryIdOf));
      return {
        control: { kind: "end", reason: "session_timeout" },
        steps: 0,
        stop: undefined,
        takenId: undefined,
        turnId: undefined,
      };
    }
    const cutoffs = run.record.consecutiveCutoffs ?? 0;
    return planActorSlice(
      run,
      session,
      maxStepsPerTurn,
      cutoffs >= MAX_CONSECUTIVE_CUTOFFS
        ? {
            code: "TURN_DEADLINE_EXCEEDED",
            message: `The turn was cut off at its maxDuration ${cutoffs} times in a row without finishing a step.`,
          }
        : undefined,
    );
  }

  async function driveClaimed(
    sessionId: string,
    claim: Claim,
    local: LocalSession,
    drive: Drive = {},
  ): Promise<WorldDeliverResult> {
    const handle = claim.handle!;
    local.driving += 1;
    local.fence = claim.record.fence;
    local.auth = claim.record.auth;
    local.leaseExpiresAt = claim.record.leaseExpiresAt;
    local.state = claim.record.state;
    local.activeTurnId = activeTurnOf(claim.record.state);
    local.channelKey =
      claim.record.channel?.channelKey ??
      claim.record.pendingInputs.find((entry) => entry.channelMeta !== undefined)?.channelMeta
        ?.channelKey;
    local.nextLineSeq = claim.record.nextLineSeq ?? 0;
    local.limits = { cutoffAt: drive.cutoffAt, deadlineAt: drive.deadlineAt };
    const shutdownCutoff = new AbortController();
    let shuttingDown = config.shutdownSignal?.aborted === true;
    let shutdownGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const armShutdownGrace = () => {
      if (config.shutdownGraceMs === undefined || shutdownGraceTimer !== undefined) return;
      if (config.shutdownGraceMs <= 0) {
        shutdownCutoff.abort();
        return;
      }
      shutdownGraceTimer = setTimeout(() => shutdownCutoff.abort(), config.shutdownGraceMs);
      shutdownGraceTimer.unref?.();
    };
    const requestShutdown = () => {
      shuttingDown = true;
      armShutdownGrace();
    };
    if (shuttingDown) armShutdownGrace();
    config.shutdownSignal?.addEventListener("abort", requestShutdown, { once: true });
    const unsubscribeShutdown = config.onShutdown?.(requestShutdown);
    const effectiveCutoffSignal =
      drive.cutoffSignal === undefined
        ? shutdownCutoff.signal
        : AbortSignal.any([drive.cutoffSignal, shutdownCutoff.signal]);
    const effectiveDrive: Drive = { ...drive, cutoffSignal: effectiveCutoffSignal };
    const run: DriveRun = {
      committing: Promise.resolve(),
      cursor: claim.cursor!,
      cut: false,
      drive: effectiveDrive,
      driving: true,
      failed: false,
      fence: claim.record.fence,
      handedOver: false,
      handle,
      knownInputs: new Set(),
      leaseLost: new AbortController(),
      local,
      nextSeq: 0,
      record: claim.record,
      sessionId,
      settledOf: new Map(),
      takenIds: new Set(),
      turnOf: new Map(),
    };
    const releaseChannel = config.openEventsChannel?.(handle.runId);
    const lease = leaseControl(run);
    const bindAlias = (token: string): Promise<boolean> =>
      lease.serialized(async () => {
        if (
          run.record.ownerId !== ownerId ||
          run.leaseLost.signal.aborted ||
          run.cut ||
          run.handedOver ||
          run.failed
        ) {
          return false;
        }
        try {
          const updated = await io.bindContinuationAliasOwned(
            handle,
            run.cursor,
            run.record,
            token,
          );
          if (updated !== undefined) {
            run.cursor = updated.cursor;
            run.record = absorbEntries(sessionId, run.record, updated.foreign);
            lease.observeMailbox(run.record);
            if (updated.conflict !== undefined) throw updated.conflict;
          }
          return true;
        } catch (error) {
          if (!isSuperseded(error)) throw error;
          run.leaseLost.abort();
          run.writer?.stop();
          io.invalidateLocalFeed(handle);
          throw lostLease(run);
        }
      });
    run.bindAlias = bindAlias;
    local.activeBindAlias = bindAlias;
    const settlement = waiterSettlement(run);
    const scheduler = wakeScheduler(run, lease, settlement);
    const stream = sliceStream(run, lease, scheduler);

    try {
      if (local.flushing) await local.flushing;
      const opened = await openWriter(
        handle,
        claim,
        () => run.record.leaseExpiresAt !== undefined && now() >= run.record.leaseExpiresAt,
      );
      run.writer = opened.writer;
      run.nextSeq = opened.allocated;
      if (claim.repair) {
        await run.writer.flush();
        run.committing = run.committing.then(() =>
          lease.serialized(async () => {
            run.record = await lease.release(
              await lease.writeOwned({
                ...run.record,
                leaseExpiresAt: undefined,
                linesDirty: undefined,
                nextLineSeq: run.nextSeq,
                ownerId: undefined,
                stagedLines: undefined,
                streamSeek: run.writer!.confirmedSeek(),
                updatedAt: now(),
              }),
            );
          }),
        );
        await run.committing;
        if (run.record.ownerId !== ownerId) {
          stopDriving(run);
          return report(run.record, false);
        }
      }
      if (hasUndispatchedChannelLines(run.record)) {
        await run.writer.flush();
        const ended = isSessionEnded(run.record);
        const readLines = async function* () {
          for await (const entry of io.readStream(handle, {
            requireThrough: run.record.nextLineSeq,
            follow: false,
            startIndex: 0,
          })) {
            const classified = classifyRecord(JSON.parse(entry.json));
            if (classified.kind === "transport" && classified.record.$eve === "progress") continue;
            if (classified.kind !== "commit" && classified.kind !== "progress") {
              throw new Error("Invalid channel line");
            }
            yield { line: classified.line, seq: entry.seq };
          }
        };
        const updatedChannel = await requireChannelHost(config.channelHost, sessionId).recover({
          drive: run,
          nextLineSeq: run.record.nextLineSeq ?? run.nextSeq,
          readLines: readLines(),
          filteredSkips: true,
          binding: run.record.channel!,
          ended,
          sessionId,
        });
        await stream.commitChannel(updatedChannel);
        if (run.record.ownerId !== ownerId) {
          await stream.finalizeRelease(ended);
          return report(
            run.record,
            false,
            ended ? { exit: { kind: "ended", output: undefined } } : undefined,
          );
        }
      }
      if (
        config.channelHost?.refreshStatus !== undefined &&
        run.record.channel?.statusKeepalive !== undefined &&
        run.record.channel.retired !== true &&
        !isSessionEnded(run.record) &&
        now() >= run.record.channel.statusKeepalive.nextRefreshAt
      ) {
        const refreshedChannel = await config.channelHost.refreshStatus({
          binding: run.record.channel,
          now: now(),
          sessionId,
          view: storedProjection(run.record.state).view,
        });
        await stream.commitChannel(refreshedChannel);
        if (run.record.ownerId !== ownerId) {
          await stream.finalizeRelease(false);
          return report(run.record, false);
        }
      }
      let session = await hydrate(handle, run.record);
      assertContinuationDrivers(sessionId, session.state, continuations);
      const sliceConfig =
        drive.observedRevision === undefined && drive.onCodeUpgraded === undefined
          ? effectiveConfig
          : {
              ...effectiveConfig,
              ...(drive.observedRevision !== undefined && {
                observedRevision: () => drive.observedRevision,
              }),
              ...(drive.onCodeUpgraded !== undefined && {
                onCodeUpgraded: (upgradedSessionId: string, targetRevision: string) => {
                  drive.onCodeUpgraded?.(targetRevision);
                  effectiveConfig.onCodeUpgraded?.(upgradedSessionId, targetRevision);
                },
              }),
            };
      const driver = createActorSliceDriver(
        sliceConfig,
        run,
        stream,
        run.leaseLost.signal,
        run.drive.claimSignal,
        run.drive.priority,
      );
      let settledTurn: SettledTurn | undefined;

      while (true) {
        if (
          shuttingDown &&
          (run.record.pendingInputs.length > 0 ||
            hasPendingControls(run.record) ||
            run.record.hasRunnableWork === true ||
            hasActiveCancel(run.record))
        ) {
          return await scheduler.handOver({ kind: "continue" }, "deadline");
        }
        const plan = planSlice(run, session);
        const cutoff = lease.cutoff();
        const running = driver.execute(plan, session);
        const slice = await Promise.race([running, cutoff.reached]).finally(cutoff.dispose);
        if (slice === "cut") {
          run.cut = true;
          if (local.fence === run.fence) {
            const interrupted = local.slice;
            local.slice = local.steering = undefined;
            interrupted?.abort();
          }
          return await scheduler.handOver({ kind: "continue" }, "cutoff");
        }
        const { ended, turn } = await driver.complete(plan, slice);
        session = slice.session;
        settledTurn = turn ?? settledTurn;
        const released = run.record.ownerId !== ownerId;
        settlement.settle(slice.outcome, released);
        if (ended) settlement.settleEnded(slice.outcome);
        if (local.waiters.size > 0 && (run.record.deliveredIds?.length ?? 0) > 0) {
          const delivered = new Set(run.record.deliveredIds);
          const pendingIds = new Set(
            (run.record.pendingInputs ?? []).flatMap((item) => {
              const direct = deliveryIdOf(item);
              const nested = (item.deliveries ?? []).map((entry) => entry.deliveryId);
              return direct !== undefined ? [direct, ...nested] : nested;
            }),
          );
          for (const id of Array.from(local.waiters.keys())) {
            if (!delivered.has(id) || pendingIds.has(id) || run.takenIds.has(id)) continue;
            const dupResult: WorldDeliverResult = {
              ...report(run.record, false, { deliveryId: id }),
              duplicate: true,
            };
            for (const w of takeWaiters(local, id, run.fence)) w.resolve(dupResult);
          }
        }
        if (released) {
          return report(run.record, false, {
            cancelled: slice.cancelled,
            exit: slice.outcome,
            settledTurn,
          });
        }
        if ((drive.deadlineAt !== undefined && now() >= drive.deadlineAt) || shuttingDown) {
          return await scheduler.handOver(slice.outcome, "deadline");
        }
      }
    } catch (error) {
      await scheduler.abandon(error);
      throw error;
    } finally {
      if (shutdownGraceTimer !== undefined) clearTimeout(shutdownGraceTimer);
      config.shutdownSignal?.removeEventListener("abort", requestShutdown);
      unsubscribeShutdown?.();
      lease.stop();
      releaseChannel?.();
      io.endLocalFeed(handle, run.fence, run.record.linesClosed === true);
      await scheduler.finish();
    }
  }

  function driveOptions(
    options: WorldDriveOptions | undefined,
    startedAt: number,
    runtime?: WorldDriveLimits,
  ): Drive {
    const own = deadlinesFrom(startedAt);
    const deadlineAt = earliest(own.deadlineAt, options?.deadlineAt, runtime?.deadlineAt);
    const cutoffAt = earliest(own.cutoffAt, options?.cutoffAt, runtime?.cutoffAt);
    return {
      claimSignal: options?.abortSignal,
      ...(deadlineAt !== undefined && { deadlineAt }),
      ...(cutoffAt !== undefined && { cutoffAt }),
      ...(options?.cutoffSignal !== undefined && { cutoffSignal: options.cutoffSignal }),
    };
  }

  const driveWake = (
    sessionId: string,
    key: string,
  ): readonly [input: WakeInput, options: WorldQueueOptions] =>
    world.capabilities?.experimental_queueHold === true
      ? [
          wakeInput(sessionId, "drive"),
          {
            experimental_hold: config.queueConsumerGroup
              ? { consumerGroup: config.queueConsumerGroup }
              : true,
            idempotencyKey: `drive:${key}`,
          },
        ]
      : [
          wakeInput(sessionId, "backstop"),
          {
            delaySeconds: Math.max(1, Math.ceil(leaseMs / 1000)),
            idempotencyKey: `backstop:${key}`,
          },
        ];

  const releaseUnusedHold = (
    sent: WorldQueueResult | undefined,
    sessionId: string,
  ): Promise<void> | undefined => {
    const hold = sent?.experimental_hold;
    if (hold?.status !== "held") return undefined;
    const releasing = hold
      .consume(async () => undefined)
      .catch((error: unknown) => {
        log.warn("failed to release unused WorldActor queue hold", { error, sessionId });
      });
    config.waitUntil?.(releasing);
    return releasing;
  };

  async function driveInRequest(
    sessionId: string,
    claim: Claim,
    local: LocalSession,
    drive: Drive,
    preSent?: WorldQueueResult,
  ): Promise<WorldDeliverResult> {
    const handle = claim.handle!;
    if (world.capabilities?.experimental_queueHold === true) {
      const sent =
        preSent ??
        (await enqueueQuietly(
          handle,
          ...driveWake(sessionId, `${handle.runId}:${claim.record.fence}`),
        ));
      const hold = sent?.experimental_hold;
      if (hold?.status === "held") {
        let result!: WorldDeliverResult;
        await hold.consume(async () => {
          result = await driveClaimed(sessionId, claim, local, { ...drive, inDelivery: true });
          return result.handover === true ? { timeoutSeconds: 0 } : undefined;
        });
        return result;
      }
      if (preSent !== undefined) {
        const backstop = enqueueQuietly(handle, wakeInput(sessionId, "backstop"), {
          delaySeconds: Math.max(1, Math.ceil(leaseMs / 1000)),
          idempotencyKey: `backstop:${handle.runId}:${claim.record.fence}`,
        });
        try {
          return await driveClaimed(sessionId, claim, local, drive);
        } finally {
          await backstop;
        }
      }
      return driveClaimed(sessionId, claim, local, drive);
    }
    if (preSent !== undefined) {
      return await driveClaimed(sessionId, claim, local, drive);
    }
    const backstop = enqueueQuietly(
      handle,
      ...driveWake(sessionId, `${handle.runId}:${claim.record.fence}`),
    );
    try {
      return await driveClaimed(sessionId, claim, local, drive);
    } finally {
      await backstop;
    }
  }

  async function readRecord(sessionId: string): Promise<WorldSessionRecord | undefined> {
    const handle = await io.open(sessionId, false);
    if (handle === undefined) return undefined;
    const { record } = await io.load(handle);
    assertAgentKey(record);
    return record;
  }

  async function* readLines(
    sessionId: string,
    options: StoredEventStreamOptions = {},
    includeLeadingProgress = false,
  ): AsyncGenerator<{ readonly seq: number; readonly epoch: number; readonly line: StoredLine }> {
    const { follow = true, signal } = options;
    const handle = await io.open(sessionId, false);
    if (handle === undefined || signal?.aborted) return;
    let startIndex = options.startIndex ?? 0;
    let loadedRecord: WorldSessionRecord | undefined;
    const needsSeekRefresh =
      follow &&
      startIndex > 0 &&
      !io.hasLocalFeed(handle, startIndex) &&
      (io.knownSeek(handle)?.seq ?? 0) < startIndex;
    if (!verifiedRunIds.has(handle.runId) || startIndex < 0 || needsSeekRefresh) {
      const pause = () =>
        new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, 20);
          signal?.addEventListener("abort", finish, { once: true });
        });
      const loadRecord = async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return (await io.load(handle)).record;
          } catch (error) {
            if (signal?.aborted) return undefined;
            if (error instanceof WorldAgentKeyMismatchError || attempt >= 4) throw error;
            await pause();
          }
        }
      };
      let loaded = await loadRecord();
      while (loaded === undefined && follow && !signal?.aborted) {
        await pause();
        if (signal?.aborted) return;
        loaded = await loadRecord();
      }
      if (loaded === undefined || signal?.aborted) return;
      assertAgentKey(loaded, handle.runId);
      loadedRecord = loaded;
      if (startIndex < 0) {
        const total = loaded.nextLineSeq ?? 0;
        startIndex = Math.max(0, total + startIndex);
      }
    }
    for await (const entry of io.readStream(handle, {
      fallbackSeek: loadedRecord?.streamSeek,
      follow,
      includeLeadingProgress,
      signal,
      startIndex,
    })) {
      const classified = classifyRecord(JSON.parse(entry.json));
      if (classified.kind === "commit" || classified.kind === "progress") {
        yield { epoch: entry.epoch, line: classified.line, seq: entry.seq };
      } else if (classified.kind === "transport" && classified.record.$eve === "progress") {
        yield { epoch: entry.epoch, line: classified.record, seq: entry.seq };
      }
    }
  }

  function lines(
    sessionId: string,
    options: StoredEventStreamOptions = {},
  ): AsyncGenerator<{ readonly seq: number; readonly epoch: number; readonly line: StoredLine }> {
    return readLines(sessionId, options, false);
  }

  async function* stream(
    sessionId: string,
    options?: StoredEventStreamOptions,
  ): AsyncGenerator<SessionStreamEvent, void, undefined> {
    const reader = createEventReader();
    for await (const { line, seq } of readLines(sessionId, options, true)) {
      yield* reader.read(line, seq);
    }
  }

  async function wakeFromQueue(
    input: WakeInput,
    meta?: WorldQueueMeta,
    options?: WorldDriveOptions,
  ): Promise<unknown> {
    return withTraceCarrier(input.traceCarrier, async () => {
      const { sessionId } = input;
      if (input.agentKey !== agentKey) {
        log.warn("dropped a WorldActor queue message addressed to a different agentKey", {
          sessionId,
        });
        return undefined;
      }
      const runtime = await runtimeDeadline();
      return claimed(sessionId, async (local) => {
        if (local.driving > 0)
          return { timeoutSeconds: visibilityDelayUntil(now() + leaseMs, now()) };
        const claim = await acquireOrEnqueue(sessionId, undefined, undefined, false, true).catch(
          (error: unknown) => {
            if (!(error instanceof WorldAgentKeyMismatchError)) throw error;
            log.warn("dropped a WorldActor queue wake for a session of another agentKey", {
              sessionId,
            });
            return undefined;
          },
        );
        if (claim === undefined) return undefined;
        const { record } = claim;
        const ts = now();
        const handoverDrainDelay = (
          drainUntil: number | undefined,
          at: number,
          handle: RunHandle | undefined,
          wakeDelay: number | undefined,
        ): number | undefined => {
          if (
            drainUntil === undefined ||
            drainUntil <= at ||
            (handle !== undefined && io.isHandoverFinalized(handle))
          ) {
            return undefined;
          }
          const drainDelay = Math.min(HANDOVER_DRAIN_POLL_SECONDS, delayUntil(drainUntil, at));
          return wakeDelay !== undefined ? Math.min(drainDelay, wakeDelay) : drainDelay;
        };
        if (!claim.acquired) {
          if (claim.ended === true) return undefined;
          if (isSessionLeaseActive(record, ts)) {
            return { timeoutSeconds: visibilityDelayUntil(record.leaseExpiresAt!, ts) };
          }
          const wakeDelay =
            record.wakeAt !== undefined && record.wakeAt > ts
              ? visibilityDelayUntil(record.wakeAt, ts)
              : undefined;
          const drainDelay =
            input.reason === "handover"
              ? handoverDrainDelay(record.handoverDrainUntil, ts, claim.handle, wakeDelay)
              : undefined;
          if (drainDelay !== undefined) return { timeoutSeconds: drainDelay };
          if (wakeDelay !== undefined) {
            return { timeoutSeconds: wakeDelay };
          }
          return undefined;
        }
        const result = await driveClaimed(sessionId, claim, local, {
          ...driveOptions(options, meta?.invocationStartedAt ?? ts, runtime),
          inDelivery: true,
          priority: "background",
        });
        if (result.handover === true) return { timeoutSeconds: 0 };
        const finishedAt = now();
        const wakeDelay =
          result.wakeAt !== undefined && result.status === "parked"
            ? visibilityDelayUntil(result.wakeAt, finishedAt)
            : undefined;
        if (
          input.reason === "handover" &&
          result.exit?.kind !== "ended" &&
          record.handoverDrainUntil !== undefined &&
          claim.handle !== undefined
        ) {
          const latest = (await io.load(claim.handle).catch(() => undefined))?.record;
          if (latest !== undefined && !isSessionEnded(latest)) {
            if (io.hasPendingFinalHooks(claim.handle)) {
              return { timeoutSeconds: 0 };
            }
            const drainDelay = handoverDrainDelay(
              latest.handoverDrainUntil,
              finishedAt,
              claim.handle,
              wakeDelay,
            );
            if (drainDelay !== undefined) return { timeoutSeconds: drainDelay };
          }
        }
        return wakeDelay !== undefined ? { timeoutSeconds: wakeDelay } : undefined;
      });
    });
  }

  function deliverAttached(
    sessionId: string,
    input: HarnessStepInput,
    options: WorldDriveOptions | undefined,
    accept: (accepted: WorldDeliverResult, nextLineSeq?: number) => void = (
      _accepted,
      nextLineSeq,
    ) => options?.onAccepted?.({ nextLineSeq }),
  ): Promise<WorldDeliverResult> {
    const runtimePromise = runtimeDeadline();
    return claimed(sessionId, async (local) => {
      const startedAt = now();
      const { addressed: baseAddressed, deliveryId } = addressDeliveryInput(
        input,
        options?.channelMeta,
        config.codeRevision ?? config.deploymentId ?? resolveProcessCodeRevision(),
      );
      const addressed =
        options?.idempotencyKey !== undefined
          ? { ...baseAddressed, idempotencyKey: options.idempotencyKey }
          : baseAddressed;
      const { leave, outcome, waiter } = registerDeliveryWaiter(
        local,
        deliveryId,
        options?.abortSignal,
      );
      const joinLocal = () => {
        waiter.fence = local.fence;
        local.inbox.push({ input: addressed, kind: "input" });
        if (
          hasTurnPayload(addressed) &&
          canAdmitDuringActiveTurn(local.state, addressed, local.activeTurnAuth, local.auth)
        ) {
          local.steering?.abort();
        }
      };
      let posted = false;
      try {
        if (local.driving > 0 || !runInRequest) {
          if (
            local.driving > 0 &&
            options?.channelMeta !== undefined &&
            local.channelKey !== undefined &&
            local.channelKey !== options.channelMeta.channelKey
          ) {
            throw new Error("Channel binding mismatch.");
          }
          const handle = await io.open(
            sessionId,
            options?.createIfMissing !== false,
            options?.createSessionOptions,
          );
          if (handle === undefined) throw new HookNotFoundError(sessionId);
          if (local.driving === 0 && !verifiedRunIds.has(handle.runId)) {
            await io.cas(handle, (existing) => {
              assertAgentKey(existing, handle.runId);
              if (existing !== undefined) return done(existing);
              const bound = initialRecord(
                sessionId,
                startedAt,
                options?.createSessionOptions?.rootSessionId,
                options?.createSessionOptions?.initialContext,
              );
              return { kind: "write", record: bound, result: bound };
            });
            markVerifiedRun(handle.runId);
          }
          await io.post(handle, { input: addressed, kind: "input" }, deliveryId);
          posted = true;
          if (!runInRequest && local.driving === 0) {
            await io.enqueue(handle, wakeInput(sessionId, "drive"), {});
            leave();
            const queued = await readRecord(sessionId);
            const result = report(queued ?? initialRecord(sessionId, startedAt), true, {
              deliveryId,
            });
            accept(result, queued?.nextLineSeq);
            return result;
          }
        }
      } catch (error) {
        leave();
        throw error;
      }
      if (posted && local.driving > 0) {
        joinLocal();
        const snapshotRecord: WorldSessionRecord = {
          ...initialRecord(sessionId, startedAt),
          ...(local.auth !== undefined && { auth: local.auth }),
          fence: local.fence ?? 0,
          leaseExpiresAt: Math.max(local.leaseExpiresAt ?? 0, now() + leaseMs),
          ownerId,
          pendingInputs: [addressed],
          ...(local.state !== undefined && { state: local.state }),
        };
        accept(report(snapshotRecord, false, { deliveryId }), local.nextLineSeq);
      } else {
        const handle = await io
          .open(sessionId, options?.createIfMissing !== false, options?.createSessionOptions)
          .catch((error: unknown) => {
            leave();
            throw error;
          });
        if (handle === undefined) {
          leave();
          if (options?.createIfMissing === false) throw new HookNotFoundError(sessionId);
          throw new Error(`WorldActor could not open session "${sessionId}".`);
        }
        const attemptKey = `${handle.runId}:${deliveryId}:${crypto.randomUUID()}`;
        if (handle.created === true) markVerifiedRun(handle.runId);
        const canSpeculateEnqueue = agentKey === undefined || verifiedRunIds.has(handle.runId);
        let claim: Claim;
        let sent: WorldQueueResult | undefined;
        let enqueueError: unknown;
        if (canSpeculateEnqueue) {
          const [claimResult, enqueueResult] = await Promise.allSettled([
            acquireOrEnqueue(
              sessionId,
              addressed,
              undefined,
              posted,
              false,
              handle,
              options?.createSessionOptions,
            ),
            enqueueStrict(handle, ...driveWake(sessionId, attemptKey)),
          ]);
          sent = enqueueResult.status === "fulfilled" ? enqueueResult.value : undefined;
          if (claimResult.status === "rejected") {
            await releaseUnusedHold(sent, sessionId);
            leave();
            throw claimResult.reason;
          }
          claim = claimResult.value!;
          if (enqueueResult.status === "rejected") enqueueError = enqueueResult.reason;
        } else {
          claim = (await acquireOrEnqueue(
            sessionId,
            addressed,
            undefined,
            posted,
            false,
            handle,
            options?.createSessionOptions,
          ).catch((error: unknown) => {
            leave();
            throw error;
          }))!;
          if (claim.acquired) {
            try {
              sent = await enqueueStrict(handle, ...driveWake(sessionId, attemptKey));
            } catch (error) {
              enqueueError = error;
            }
          }
        }
        if (claim.acquired && enqueueError !== undefined) {
          const rolledBackInputs =
            claim.appended === true || posted
              ? claim.record.pendingInputs.filter((entry) => deliveryIdOf(entry) !== deliveryId)
              : claim.record.pendingInputs;
          await io
            .write(handle, claim.cursor!, {
              ...claim.record,
              ...(claim.takeover === true && { linesDirty: true as const }),
              leaseExpiresAt: undefined,
              ownerId: undefined,
              pendingInputs: rolledBackInputs,
              updatedAt: now(),
            })
            .catch((rollbackError: unknown) => {
              log.warn("failed to roll back WorldActor lease after queue admission failure", {
                deliveryId,
                error: rollbackError,
                sessionId,
              });
            });
          leave();
          throw enqueueError;
        }
        if (!claim.acquired) releaseUnusedHold(sent, sessionId);
        if (claim.acquired && claim.takeover !== true) {
          io.beginLocalFeed(handle, claim.record.fence, claim.record.nextLineSeq ?? 0);
        }
        const runtime = claim.acquired ? await runtimePromise : undefined;
        accept(
          report(
            claim.record,
            !claim.acquired,
            claim.ended === true
              ? { deliveryId, exit: { kind: "ended", output: undefined } }
              : { deliveryId },
          ),
          claim.record.nextLineSeq,
        );
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          driveInRequest(
            sessionId,
            claim,
            local,
            driveOptions(options, startedAt, runtime),
            sent,
          ).catch((error: unknown) => {
            io.endLocalFeed(handle, claim.record.fence);
            leave();
            waiter.reject(error);
          });
        } else if (claim.ended === true) {
          leave();
          return report(claim.record, false, {
            deliveryId,
            exit: { kind: "ended", output: undefined },
          });
        } else if (
          claim.duplicate === true ||
          claim.record.ownerId !== ownerId ||
          local.driving === 0 ||
          local.fence !== claim.record.fence
        ) {
          if (claim.ignoredDuplicateId !== undefined) {
            await emitIgnoredDuplicateDelivery(sessionId, claim.ignoredDuplicateId);
          }
          leave();
          return {
            ...report(claim.record, claim.duplicate !== true, { deliveryId }),
            duplicate: claim.duplicate,
          };
        } else joinLocal();
      }
      return await outcome.catch(attachDeliveryIdOnError(deliveryId));
    });
  }

  function deliverDetached(
    sessionId: string,
    input: HarnessStepInput,
    options: WorldDriveOptions,
  ): Promise<WorldDeliverResult> {
    const {
      abortSignal,
      channelMeta,
      detached: _detached,
      idempotencyKey,
      onAccepted,
      ...limits
    } = options;
    const { addressed: baseAddressed, deliveryId } = addressDeliveryInput(
      input,
      channelMeta,
      config.codeRevision ?? config.deploymentId ?? resolveProcessCodeRevision(),
    );
    const addressed =
      idempotencyKey !== undefined ? { ...baseAddressed, idempotencyKey } : baseAddressed;
    return new Promise<WorldDeliverResult>((resolve, reject) => {
      let answered = false;
      const answer = (settle: () => void) => {
        if (answered) return;
        answered = true;
        abortSignal?.removeEventListener("abort", aborted);
        settle();
      };
      const aborted = () => answer(() => reject(abortSignal!.reason));
      if (abortSignal?.aborted === true) return aborted();
      abortSignal?.addEventListener("abort", aborted, { once: true });
      const turn = deliverAttached(sessionId, addressed, limits, (accepted, nextLineSeq) => {
        onAccepted?.({ nextLineSeq });
        answer(() => resolve(accepted));
      }).then(
        async (result) => {
          answer(() => resolve(result));
          await config.onDetachedSettled?.(result);
          return result;
        },
        (error: unknown) => {
          answer(() => reject(error));
          log.warn("a detached WorldActor turn failed", { deliveryId, error, sessionId });
          return undefined;
        },
      );
      config.waitUntil?.(turn);
    });
  }

  const emitOutOfBandStoredLine = async (
    sessionId: string,
    line: CommitLine<SessionEvent>,
  ): Promise<void> => {
    const handle = await io.open(sessionId, false);
    if (handle === undefined) return;
    const fitted = fitLineBytes(line);
    if (fitted === undefined) return;
    const json = lineJson(fitted.line);
    const outcome = await io.cas<
      | { readonly kind: "skip" }
      | {
          readonly kind: "direct";
          readonly epoch: number;
          readonly priorStreamSeek?: StreamSeek;
          readonly seq: number;
          readonly takeover?: true;
        }
      | { readonly kind: "oob"; readonly epoch: number }
    >(handle, (existing) => {
      if (existing === undefined) return done({ kind: "skip" });
      assertAgentKey(existing, handle.runId);
      if (isSessionEnded(existing)) return done({ kind: "skip" });
      const ts = now();
      if (isSessionLeaseActive(existing, ts)) {
        return done({ epoch: existing.fence, kind: "oob" });
      }
      const seq = existing.nextLineSeq ?? 0;
      const isTakeover = existing.ownerId !== undefined || existing.linesDirty === true;
      const streamSeek = isTakeover
        ? existing.streamSeek
        : advanceStreamSeek(existing.streamSeek, io.confirmedSeek(handle, existing.fence));
      const stagedLines = [
        ...(existing.stagedLines?.filter(({ seq: s }) => s >= (streamSeek?.seq ?? 0)) ?? []),
        { line: fitted.line, seq },
      ];
      const leased = leaseFor(
        handle,
        {
          ...existing,
          nextLineSeq: seq + 1,
          stagedLines,
          ...(streamSeek !== undefined && { streamSeek }),
        },
        ts,
      );
      return {
        kind: "write",
        record: leased,
        result: {
          epoch: leased.fence,
          kind: "direct",
          ...(streamSeek !== undefined && { priorStreamSeek: streamSeek }),
          seq,
          ...(isTakeover && { takeover: true as const }),
        },
      };
    });
    if (outcome.result.kind === "direct") {
      const written = outcome.written!;
      const { epoch, priorStreamSeek, seq, takeover } = outcome.result;
      let flushedSeek: StreamSeek | undefined;
      let effectiveNextLineSeq = seq + 1;
      try {
        if (
          takeover === true ||
          (seq > 0 && priorStreamSeek === undefined) ||
          (priorStreamSeek !== undefined && priorStreamSeek.seq < seq)
        ) {
          const opened = await openWriter(
            handle,
            {
              acquired: true,
              handle,
              record: written.record,
              ...(takeover === true && { takeover: true as const }),
            },
            () => false,
          );
          try {
            if (opened.start > seq) {
              const adjustedSeq = opened.allocated;
              opened.writer.put(adjustedSeq, json);
              effectiveNextLineSeq = adjustedSeq + 1;
            } else if (opened.allocated > effectiveNextLineSeq) {
              effectiveNextLineSeq = opened.allocated;
            }
            await opened.writer.flush();
            flushedSeek = opened.writer.confirmedSeek();
            if (flushedSeek !== undefined && flushedSeek.seq > effectiveNextLineSeq) {
              effectiveNextLineSeq = flushedSeek.seq;
            }
          } finally {
            opened.writer.stop();
          }
        } else {
          await io.writeDirectLine(handle, epoch, seq, json);
          flushedSeek = io.confirmedSeek(handle, epoch);
        }
      } catch (writeError) {
        await io
          .write(handle, written.cursor, {
            ...written.record,
            leaseExpiresAt: undefined,
            linesDirty: true,
            ownerId: undefined,
            updatedAt: now(),
          })
          .catch(() => undefined);
        throw writeError;
      }
      const nextSeek = advanceStreamSeek(written.record.streamSeek, flushedSeek);
      const releasedRecord: WorldSessionRecord = {
        ...written.record,
        leaseExpiresAt: undefined,
        linesDirty: undefined,
        nextLineSeq: effectiveNextLineSeq,
        ownerId: undefined,
        stagedLines: undefined,
        ...(nextSeek !== undefined && { streamSeek: nextSeek }),
        updatedAt: now(),
      };
      const released = await io
        .write(handle, written.cursor, releasedRecord)
        .catch((error: unknown) => {
          if (isSuperseded(error)) return undefined;
          throw error;
        });
      const local = getLocal(sessionId);
      if (local !== undefined) local.nextLineSeq = effectiveNextLineSeq;
      if (released !== undefined) {
        const after = absorbEntries(sessionId, releasedRecord, released.foreign);
        if (
          released.foreign.length > 0 ||
          hasAdmittablePendingInput(after) ||
          hasActiveCancel(after) ||
          hasPendingControls(after)
        ) {
          await enqueueQuietly(handle, wakeInput(sessionId, "drive"), { delaySeconds: 0 });
        }
      }
    } else if (outcome.result.kind === "oob") {
      await io.writeOutOfBandLine(handle, outcome.result.epoch, json);
    }
  };

  const emitIgnoredDuplicateDelivery = async (
    sessionId: string,
    deliveryId: string,
  ): Promise<void> => {
    await emitOutOfBandStoredLine(sessionId, {
      at: new Date(now()).toISOString(),
      facts: admitDeliveries([{ deliveryId, ignored: { reason: "duplicate idempotency key" } }]),
      outOfBand: true,
    });
  };

  function absorbEntries(
    sessionId: string,
    record: WorldSessionRecord,
    entries: readonly MailboxEntry[],
  ): WorldSessionRecord {
    return absorb(record, entries, (ignoredDeliveryId) => {
      void emitIgnoredDuplicateDelivery(sessionId, ignoredDeliveryId).catch(() => undefined);
    });
  }

  const self: WorldActorRuntime = {
    async bindContinuationAlias(sessionId, token, createOptions) {
      const activeBind = getLocal(sessionId)?.activeBindAlias;
      if (activeBind !== undefined && (await activeBind(token))) return;
      await io.bindContinuationAlias(sessionId, token, createOptions);
    },
    cancel: controls.cancel,
    clear: (sessionId, options) =>
      controls.runControl(
        sessionId,
        options?.deliveryId !== undefined
          ? { delivery: { deliveryId: options.deliveryId }, kind: "clear" }
          : "clear",
      ),
    compact: (sessionId, options) =>
      controls.runControl(
        sessionId,
        options?.deliveryId !== undefined
          ? { delivery: { deliveryId: options.deliveryId }, kind: "compact" }
          : "compact",
        options,
      ),
    driveLimits: (sessionId) => getLocal(sessionId)?.limits,
    deliver: (sessionId, input, options) =>
      options?.detached === true
        ? deliverDetached(sessionId, input, options)
        : deliverAttached(sessionId, input, options),
    async emitData(sessionId, event) {
      await emitOutOfBandStoredLine(
        sessionId,
        toOutOfBandCommitLine(event, new Date(now()).toISOString()),
      );
    },
    end: (sessionId, reason, options) =>
      controls.runControl(sessionId, {
        ...(options?.deliveryId !== undefined && {
          delivery: { deliveryId: options.deliveryId },
        }),
        kind: "end",
        reason,
      }),
    settleControl: (sessionId, options) =>
      controls.runControl(sessionId, {
        delivery: { deliveryId: options.deliveryId },
        kind: "settle-control",
        outcome: options.outcome,
        ...(options.reason !== undefined && { reason: options.reason }),
        source: options.source,
      }),
    settleRelayed: (sessionId, options) =>
      controls.runControl(sessionId, {
        ...options,
        kind: "settle-relayed",
      }),

    getRecord: readRecord,
    async getStreamTailInfo(sessionId) {
      const handle = await io.open(sessionId, false);
      if (handle === undefined) return { tailIndex: -1 };
      const { record } = await io.load(handle);
      assertAgentKey(record, handle.runId);
      if (record === undefined) return { tailIndex: -1 };
      return {
        tailIndex: (record.nextLineSeq ?? 0) - 1,
        version: EVE_MESSAGE_STREAM_VERSION,
      };
    },
    getTurnState: async (sessionId) =>
      projectActiveTurnFromRecord(await readRecord(sessionId), now()),

    async handleQueueMessage(message, meta, options) {
      const input = (message as { readonly input?: unknown } | null)?.input;
      if (!isWakeInput(input)) return undefined;
      if ((input.route ?? []).length > route.length) {
        log.warn(
          "dropped a WorldActor queue message for a subagent route this runtime does not serve",
          {
            route: input.route,
            sessionId: input.sessionId,
          },
        );
        return undefined;
      }
      try {
        return await wakeFromQueue(input, meta, options);
      } catch (error) {
        if (isRunInactive(error) || isStreamAlreadyClosed(error)) {
          return undefined;
        }
        if (isNonBinaryEnvelopeError(error)) {
          const runId =
            (await io.open(input.sessionId, false).catch(() => undefined))?.runId ??
            input.sessionId;
          const terminal = await world.runs
            .get(runId, { resolveData: "none" })
            .then((run) => run.status !== undefined && TERMINAL_RUN_STATUSES.has(run.status))
            .catch((lookupError: unknown) => isRunInactive(lookupError));
          if (terminal) return undefined;
        }
        throw error;
      }
    },

    async history(sessionId) {
      const handle = await io.open(sessionId, false);
      if (handle === undefined) return [];
      const { record } = await io.load(handle);
      assertAgentKey(record);
      return record === undefined ? [] : (await hydrate(handle, record)).history;
    },

    lines,

    async checkCodeUpgrade(sessionId, targetRevision) {
      if (codeRevision === undefined || targetRevision === codeRevision) return "retained";
      const currentLocal = getLocal(sessionId);
      if (currentLocal !== undefined && currentLocal.driving > 0) return "retained";
      return await claimed(sessionId, async (local) => {
        if (local.driving > 0) return "retained";
        const handle = await io.open(sessionId, false);
        if (handle === undefined) return "retained";
        const outcome = await io.cas<Claim | undefined>(handle, (existing) => {
          if (existing === undefined) return done(undefined);
          assertAgentKey(existing);
          const ts = now();
          if (isSessionEnded(existing) || isSessionLeaseActive(existing, ts)) {
            return done(undefined);
          }
          if (
            existing.pendingInputs.length > 0 ||
            (existing.pendingControls?.length ?? 0) > 0 ||
            existing.hasRunnableWork === true ||
            !isSessionStateEligibleForUpgrade(existing.state, ts)
          ) {
            return done(undefined);
          }
          const record = leaseFor(handle, existing, ts);
          return {
            kind: "write",
            record,
            result: { acquired: true, record, ...takeoverOf(existing) },
          };
        });
        const claim = claimOf(handle, { result: outcome.result, written: outcome.written });
        if (claim?.acquired !== true) return "retained";
        let upgraded = false;
        await driveClaimed(sessionId, claim, local, {
          observedRevision: targetRevision,
          onCodeUpgraded: () => {
            upgraded = true;
          },
        });
        return upgraded ? "upgraded" : "retained";
      });
    },

    async openSession(sessionId, createOptions) {
      const handle = await io.open(sessionId, true, createOptions);
      if (handle === undefined) {
        throw new Error(`WorldActor could not open session "${sessionId}".`);
      }
      if (createOptions?.initialContext !== undefined) {
        const ts = now();
        await io.cas(handle, (existing) => {
          if (existing !== undefined) return done(existing);
          const bound = initialRecord(
            sessionId,
            ts,
            createOptions.rootSessionId,
            createOptions.initialContext,
          );
          return { kind: "write", record: bound, result: bound };
        });
        markVerifiedRun(handle.runId);
      }
      return handle.runId;
    },

    stepsRunning: (sessionId) => (getLocal(sessionId)?.slice !== undefined ? 1 : 0),

    async seedSession(sessionId, record, seedOptions) {
      const seeded =
        agentKey !== undefined && record.agentKey === undefined ? { ...record, agentKey } : record;
      assertAgentKey(seeded);
      const handle = await io.seedSession(sessionId, seeded, seedOptions);
      return handle.runId;
    },

    registerQueueHandler: (handler = (message, meta) => self.handleQueueMessage(message, meta)) =>
      registerWorldQueueHandler(world, queuePrefixOf(io.topic), handler),

    resolveContinuationAlias: (token) => io.resolveContinuationAlias(token),

    runIdOf: async (sessionId) => (await io.open(sessionId, false))?.runId,

    scanDueAlarms: async (at = now()) =>
      (await scanWorldAlarmEntries(world, io, at))
        .filter((entry) => entry.agentKey === agentKey)
        .map((entry) => entry.sessionId),

    stream,

    wake: (sessionId, options) => {
      const runtimePromise = runtimeDeadline();
      return claimed(sessionId, async (local) => {
        const startedAt = now();
        const claim = await acquireOrEnqueue(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveInRequest(sessionId, claim, local, {
          ...driveOptions(options, startedAt, await runtimePromise),
          priority: "background",
        });
      });
    },
  };
  return self;
}
