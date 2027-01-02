import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { createActorSliceDriver, type ActorSliceCommit } from "#hosts/fenced/actor-slice-driver.js";
import { createActorPublisher } from "#hosts/fenced/actor-publisher.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession, HarnessStepInput, SettledTurn, StepOutcome } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  encodeLineBytes,
  fitLineBytes,
  isStoredLine,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import { createEventReader, linesOf } from "#protocol/session-lines.js";
import {
  activeChannelKeyOf,
  dispatchChannelProgress,
  requireChannelHost,
  type ChannelBatchItem,
} from "#hosts/fenced/actor-channel.js";
import {
  addressDeliveryInput,
  assertContinuationDrivers,
  attachDeliveryIdOnError,
  buildActorReport,
  projectActorCheckpoint,
  shouldRetainActorLease,
  createActorControls,
  createLocalSessionRegistry,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_STEPS_PER_TURN,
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
  deliveryDedupeKeysOf,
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
  loadHistoryChunks,
  mergeCancelRequested,
  saveHistoryChunks,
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
  resolveBareWakeFromRun,
  TOKEN_PREFIX,
  WORKFLOW_NAME,
  type Cursor,
  type LineWriter,
  type MailboxEntry,
  type Plan,
  type RunHandle,
  type RunIo,
  type StreamSeek,
  type WakeInput,
  type WorldIoConfig,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import { projectActiveTurnFromRecord } from "#hosts/fenced/active-turn.js";
import type { WorldPort, WorldQueueOptions, WorldQueueResult } from "./world-port.js";

const log = createLogger("execution.world-actor");

const DEFAULT_HANDOVER_RESERVE_MS = 30_000;
const MAX_CONSECUTIVE_CUTOFFS = 3;
const MAX_QUEUE_DELAY_SECONDS = 23 * 60 * 60;
const MAX_CAS_RETRIES = 16;
const QUEUE_SEND_ATTEMPTS = 3;
const CUTOFF_POLL_MS = 100;
export const CHILD_CUTOFF_MARGIN_MS = 2 * CUTOFF_POLL_MS;
const text = new TextDecoder();

export interface WorldActorConfig
  extends Omit<FencedActorConfig, "storage" | "lines">, WorldIoConfig {
  readonly runInRequest?: boolean;
  readonly onShutdown?: (notify: () => void) => (() => void) | void;
  readonly shutdownGraceMs?: number;
  readonly liveProgress?: boolean;
  readonly streamFlushMs?: number;
  readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
  readonly io?: RunIo;
  readonly route?: readonly string[];
  readonly agentKey?: string;
  readonly queueConsumerGroup?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onDetachedSettled?: (result: WorldDeliverResult) => Promise<void> | void;
}

export interface WorldDriveOptions {
  readonly abortSignal?: AbortSignal;
  readonly channelMeta?: ChannelDeliveryMeta;
  readonly idempotencyKey?: string;
  readonly knownNew?: boolean;
  readonly onAccepted?: (accepted: ActorAccepted) => void;
  readonly requireExisting?: boolean;
  readonly deadlineAt?: number;
  readonly cutoffAt?: number;
  readonly cutoffSignal?: AbortSignal;
  readonly detached?: boolean;
  readonly userStatePatch?: import("#shared/json.js").JsonObject;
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
}

interface LocalSession extends BaseLocalSession<WorldDeliverResult> {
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
  readonly ended?: true;
  readonly notActive?: true;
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
  readonly priority?: "foreground" | "background";
}

interface DriveRun extends ActorDriveState<WorldSessionRecord, WorldDeliverResult, LocalSession> {
  readonly sessionId: string;
  readonly handle: RunHandle;
  readonly drive: Drive;
  readonly leaseLost: AbortController;
  cursor: Cursor;
  committing: Promise<void>;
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

const delayUntil = (at: number, from: number) =>
  Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(1, Math.ceil((at - from) / 1000)));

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
          isSessionDue(record, at)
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
  const io =
    config.io ??
    createRunIo(
      { ...config, isSessionPinned: (sessionId) => (getLocal(sessionId)?.driving ?? 0) > 0 },
      specVersion,
    );
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const reserveMs = config.handoverReserveMs ?? DEFAULT_HANDOVER_RESERVE_MS;
  const runInRequest = config.runInRequest ?? true;
  const liveProgress = config.liveProgress ?? true;
  const now = config.now ?? (() => Date.now());
  const continuations = config.continuations ?? [createResumableToolDriver({ now })];
  const effectiveConfig =
    continuations === config.continuations ? config : { ...config, continuations };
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

  const initialRecord = (sessionId: string, ts: number): WorldSessionRecord => {
    const rootSessionId = config.rootSessionIdOf?.(sessionId);
    return {
      ...createInitialSessionRecord(sessionId, ts),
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
    requireExisting = false,
  ): Promise<Claim | undefined> {
    const handle =
      existingHandle ??
      (await io.open(
        sessionId,
        input !== undefined && !requireExisting,
        route.length > 0 ? { route } : undefined,
      ));
    if (handle === undefined) {
      return requireExisting
        ? {
            acquired: false,
            ended: true,
            notActive: true,
            record: initialRecord(sessionId, now()),
          }
        : undefined;
    }
    const id = deliveryIdOf(input);
    const dedupeKeys = deliveryDedupeKeysOf(input);
    let posted = alreadyPosted;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const outcome = await io.cas<Claim | "post" | undefined>(handle, async (existing) => {
        if (existing === undefined) {
          if (requireExisting) {
            return done({
              acquired: false,
              ended: true,
              notActive: true,
              record: initialRecord(sessionId, now()),
            });
          }
          if (input === undefined) return done(undefined);
        }
        assertAgentKey(existing);
        assertChannelBindingMatch(existing, input?.channelMeta);
        if (
          existing !== undefined &&
          (isSessionEnded(existing) || (requireExisting && existing.channel?.retired === true)) &&
          !(input === undefined && cancel === undefined && hasUndispatchedChannelLines(existing))
        ) {
          return done({
            acquired: false,
            ended: true,
            ...(requireExisting && { notActive: true as const }),
            record: existing,
          });
        }
        const ts = now();
        const current = existing ?? initialRecord(sessionId, ts);
        const active = isSessionLeaseActive(current, ts);
        const queued =
          dedupeKeys.length > 0 &&
          current.pendingInputs.some((pending) =>
            deliveryDedupeKeysOf(pending).some((key) => dedupeKeys.includes(key)),
          );
        const delivered =
          dedupeKeys.length > 0 &&
          dedupeKeys.some((key) => current.deliveredIds?.includes(key) === true);
        if (delivered || (!posted && queued && active)) {
          return done({
            acquired: false,
            ...(!posted && { duplicate: true as const }),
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

        const repair = onlyIfDue && !isSessionDue(current, ts);
        if (
          repair &&
          (!hasUnpublishedLines(handle, current) ||
            (!current.linesDirty &&
              (await io.publishedThrough(handle, current.fence, current.nextLineSeq ?? 0))))
        ) {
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

  async function acquireForControl(sessionId: string): Promise<Claim> {
    const handle = (await io.open(sessionId, true, route.length > 0 ? { route } : undefined))!;
    const outcome = await io.cas<Claim>(handle, (existing) => {
      assertAgentKey(existing);
      if (existing !== undefined && isSessionEnded(existing)) {
        return done({ acquired: false, ended: true, record: existing });
      }
      const ts = now();
      const current = existing ?? initialRecord(sessionId, ts);
      if (isSessionLeaseActive(current, ts)) return done({ acquired: false, record: current });
      const record = leaseFor(handle, current, ts);
      return { kind: "write", record, result: { acquired: true, record, ...takeoverOf(current) } };
    });
    return claimOf(handle, outcome)!;
  }

  async function acquireExistingForControl(sessionId: string): Promise<Claim | undefined> {
    const handle = await io.open(sessionId, false);
    if (handle === undefined) return undefined;
    const outcome = await io.cas<Claim | undefined>(handle, (existing) => {
      if (existing === undefined) return done(undefined);
      assertAgentKey(existing);
      if (isSessionEnded(existing)) {
        return done({ acquired: false, ended: true, record: existing });
      }
      const ts = now();
      if (isSessionLeaseActive(existing, ts)) return done({ acquired: false, record: existing });
      const record = leaseFor(handle, existing, ts);
      return { kind: "write", record, result: { acquired: true, record, ...takeoverOf(existing) } };
    });
    return claimOf(handle, outcome);
  }

  const report = (record: WorldSessionRecord, queuedOnly: boolean, outcome?: ActorOutcome) =>
    buildActorReport(record, queuedOnly, now(), outcome);

  const controls = createActorControls(
    claimed,
    forget,
    now,
    acquireForControl,
    (id, turnId) => acquireOrEnqueue(id, undefined, turnId ?? true),
    (id, claim, local) => driveInRequest(id, claim, local, driveOptions(undefined, now())),
    acquireExistingForControl,
  );

  const wakeInput = (
    sessionId: string,
    reason: WakeInput["reason"],
    wakeAt?: number,
  ): WakeInput => ({
    eve: 1,
    reason,
    sessionId,
    ...(agentKey !== undefined && { agentKey }),
    ...(route.length > 0 && { route }),
    ...(wakeAt !== undefined && { wakeAt }),
  });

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

  async function openWriter(handle: RunHandle, claim: Claim) {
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
    });
    const covered = new Set(pending.map(({ seq }) => seq));
    for (let seq = start; seq < allocated; seq += 1) {
      if (!covered.has(seq)) writer.put(seq, undefined);
    }
    for (const { line, seq } of pending) writer.put(seq, lineJson(line));
    return { allocated, writer };
  }

  const lostLease = (run: DriveRun) =>
    new Error(`Lost WorldActor lease for session "${run.sessionId}" at fence ${run.fence}.`);

  const stopDriving = (run: DriveRun) => {
    if (!run.driving) return;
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

    const observeMailbox = (latest: WorldSessionRecord) => observeMailboxForSlice(run, latest);

    const writeOwned = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      try {
        const written = await io.write(handle, run.cursor, next);
        run.cursor = written.cursor;
        return absorb(next, written.foreign);
      } catch (error) {
        if (!isSuperseded(error)) throw error;
        run.leaseLost.abort();
        run.writer?.stop();
        io.invalidateLocalFeed(handle);
        throw lostLease(run);
      }
    };

    const release = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      const late = absorb(next, local.inbox.splice(0));
      if (
        next.ownerId !== undefined ||
        isSessionEnded(next) ||
        (!hasAdmittablePendingInput(late) && !hasActiveCancel(late))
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
      Math.max(1, Math.floor(leaseMs / 3)),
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
          ...absorb(run.record, local.inbox.splice(0)),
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
              ...absorb(run.record, local.inbox.splice(0)),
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
        const latest = absorb(run.record, local.inbox.splice(0));
        const keep =
          entry?.sliceEnd === false ||
          shouldRetainActorLease(latest, {
            forceRelease: entry?.forceRelease,
            hasControls: local.controls.length > 0,
          });
        const updatedAt = now();
        run.record = await lease.release(
          await lease.writeOwned({
            ...latest,
            channel,
            updatedAt,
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
      const flushing = flush
        .then(() => (ended ? undefined : run.writer!.release()))
        .catch((error: unknown) => {
          log.warn("a released session's stream lines are still unwritten", { error, sessionId });
        });
      local.flushing = afterRelease
        ? Promise.all([flushing, afterRelease.catch(() => undefined)]).then(() => undefined)
        : flushing;
      stopDriving(run);
      await scheduler.scheduleAlarm(run.record);
      if (ended) {
        await flush;
        await run.writer!.closeStream();
        io.endLocalFeed(handle, fence, true);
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
              hasLiveListeners: () =>
                liveProgress || config.channelHost?.dispatchProgress !== undefined,
              emit(progress) {
                if (liveProgress) {
                  const fitted = fitLineBytes({ progress });
                  if (fitted !== undefined)
                    run.writer!.put(run.nextSeq++, text.decode(fitted.bytes), false);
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
          const latest = absorb(run.record, local.inbox.splice(0));
          const activeChannelKey = activeChannelKeyOf(latest, run.taken?.channelMeta?.channelKey);
          const hasChannelWork = activeChannelKey !== undefined;
          if (hasChannelWork) requireChannelHost(config.channelHost, sessionId);
          const dispatch =
            hasChannelWork &&
            ((channelItems?.length ?? 0) > 0 ||
              sliceEnd ||
              (latest.channel !== undefined && latest.channel.dispatchedSeq < throughSeq));
          const checkpoint = projectActorCheckpoint(latest, {
            ...entry,
            facts,
            firstSeq: first,
            hasControls: local.controls.length > 0,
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
          const next: WorldSessionRecord = {
            ...checkpoint,
            agentKey: latest.agentKey,
            consecutiveCutoffs: sliceEnd ? undefined : latest.consecutiveCutoffs,
            historyTail: sealed < history.length ? history.slice(sealed) : undefined,
            nextLineSeq: throughSeq + 1,
            stagedLines: stagedLines.length > 0 ? stagedLines : undefined,
            streamSeek,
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
    run.record = absorb(run.record, run.local.inbox.splice(0));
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
    adoptedReleaseChannel?: () => void,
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
    const releaseChannel = adoptedReleaseChannel ?? config.openEventsChannel?.(handle.runId);
    const lease = leaseControl(run);
    const settlement = waiterSettlement(run);
    const scheduler = wakeScheduler(run, lease, settlement);
    const stream = sliceStream(run, lease, scheduler);

    try {
      if (local.flushing) await local.flushing;
      const opened = await openWriter(handle, claim);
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
            const parsed: unknown = JSON.parse(entry.json);
            if (!isStoredLine(parsed)) throw new Error("Invalid channel line");
            yield { line: parsed, seq: entry.seq };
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
      let session = await hydrate(handle, run.record);
      assertContinuationDrivers(sessionId, session.state, continuations);
      const driver = createActorSliceDriver(
        effectiveConfig,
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

  function driveOptions(options: WorldDriveOptions | undefined, startedAt: number): Drive {
    const own = deadlinesFrom(startedAt);
    const deadlineAt = earliest(own.deadlineAt, options?.deadlineAt);
    const cutoffAt = earliest(own.cutoffAt, options?.cutoffAt);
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
    adoptedReleaseChannel?: () => void,
  ): Promise<WorldDeliverResult> {
    let ownedRelease = adoptedReleaseChannel;
    const takeRelease = () => {
      const release = ownedRelease;
      ownedRelease = undefined;
      return release;
    };
    const handle = claim.handle!;
    try {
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
            result = await driveClaimed(
              sessionId,
              claim,
              local,
              { ...drive, inDelivery: true },
              takeRelease(),
            );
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
            return await driveClaimed(sessionId, claim, local, drive, takeRelease());
          } finally {
            await backstop;
          }
        }
        return await driveClaimed(sessionId, claim, local, drive, takeRelease());
      }
      if (preSent !== undefined) {
        return await driveClaimed(sessionId, claim, local, drive, takeRelease());
      }
      const backstop = enqueueQuietly(
        handle,
        ...driveWake(sessionId, `${handle.runId}:${claim.record.fence}`),
      );
      try {
        return await driveClaimed(sessionId, claim, local, drive, takeRelease());
      } finally {
        await backstop;
      }
    } finally {
      takeRelease()?.();
    }
  }

  async function readRecord(sessionId: string): Promise<WorldSessionRecord | undefined> {
    const handle = await io.open(sessionId, false);
    if (handle === undefined) return undefined;
    const { record } = await io.load(handle);
    assertAgentKey(record);
    return record;
  }

  async function* lines(
    sessionId: string,
    options: StoredEventStreamOptions = {},
  ): AsyncGenerator<{ readonly seq: number; readonly epoch: number; readonly line: StoredLine }> {
    const { follow = true, signal } = options;
    const handle = await io.open(sessionId, false);
    if (handle === undefined || signal?.aborted) return;
    let startIndex = options.startIndex ?? 0;
    let loadedRecord: WorldSessionRecord | undefined;
    if (!verifiedRunIds.has(handle.runId) && startIndex >= 0) {
      const peeked = io.peekRecord(sessionId);
      if (peeked !== undefined) {
        assertAgentKey(peeked, handle.runId);
        loadedRecord = peeked;
      }
    }
    if (!verifiedRunIds.has(handle.runId) || startIndex < 0) {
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
      signal,
      startIndex,
    })) {
      const line: unknown = JSON.parse(entry.json);
      if (isStoredLine(line)) yield { epoch: entry.epoch, line, seq: entry.seq };
    }
  }

  async function* stream(
    sessionId: string,
    options?: StoredEventStreamOptions,
  ): AsyncGenerator<SessionStreamEvent, void, undefined> {
    const reader = createEventReader();
    for await (const { line, seq } of lines(sessionId, options)) yield* reader.read(line, seq);
  }

  async function wakeFromQueue(
    input: WakeInput,
    meta?: WorldQueueMeta,
    options?: WorldDriveOptions,
  ): Promise<unknown> {
    const { sessionId } = input;
    if (input.agentKey !== agentKey) {
      log.warn("dropped a WorldActor queue message addressed to a different agentKey", {
        sessionId,
      });
      return undefined;
    }
    const deadline = options?.deadlineAt === undefined ? await runtimeDeadline() : undefined;
    const limits: WorldDriveOptions = {
      ...options,
      cutoffAt: options?.cutoffAt ?? deadline?.cutoffAt,
      deadlineAt: options?.deadlineAt ?? deadline?.deadlineAt,
    };
    return claimed(sessionId, async (local) => {
      if (local.driving > 0) return { timeoutSeconds: delayUntil(now() + leaseMs, now()) };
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
      if (!claim.acquired) {
        if (claim.ended === true) return undefined;
        if (isSessionLeaseActive(record, ts)) {
          return { timeoutSeconds: delayUntil(record.leaseExpiresAt!, ts) };
        }
        if (record.wakeAt !== undefined && record.wakeAt > ts) {
          return { timeoutSeconds: delayUntil(record.wakeAt, ts) };
        }
        return undefined;
      }
      const result = await driveClaimed(sessionId, claim, local, {
        ...driveOptions(limits, meta?.invocationStartedAt ?? ts),
        inDelivery: true,
        priority: "background",
      });
      if (result.handover === true) return { timeoutSeconds: 0 };
      return result.wakeAt !== undefined && result.status === "parked"
        ? { timeoutSeconds: delayUntil(result.wakeAt, now()) }
        : undefined;
    });
  }

  function deliverAttached(
    sessionId: string,
    input: HarnessStepInput,
    options: WorldDriveOptions | undefined,
    accept: (
      accepted: WorldDeliverResult,
      nextLineSeq?: number,
      duplicate?: boolean,
      duplicateWithDifferentId?: true,
      sessionNotActive?: true,
    ) => void = (_accepted, nextLineSeq, duplicate, duplicateWithDifferentId, sessionNotActive) =>
      options?.onAccepted?.({
        ...(duplicate !== undefined && { duplicate }),
        ...(duplicateWithDifferentId === true && { duplicateWithDifferentId: true as const }),
        ...(sessionNotActive === true && { sessionNotActive: true as const }),
        nextLineSeq,
      }),
  ): Promise<WorldDeliverResult> {
    return claimed(sessionId, async (local) => {
      const startedAt = now();
      const requireExisting = options?.requireExisting === true;
      const { addressed, deliveryId } = addressDeliveryInput(
        input,
        options?.channelMeta,
        options?.idempotencyKey,
        options?.userStatePatch,
      );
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
            !requireExisting || local.driving > 0,
            options?.knownNew === true || route.length > 0
              ? {
                  ...(options?.knownNew === true && { knownNew: true }),
                  ...(route.length > 0 && { route }),
                }
              : undefined,
          );
          if (handle === undefined) {
            leave();
            const missing = initialRecord(sessionId, startedAt);
            const result = report(missing, false, {
              deliveryId,
              exit: { kind: "ended", output: undefined },
            });
            accept(result, undefined, undefined, undefined, true);
            return result;
          }
          if (local.driving === 0 && (requireExisting || !verifiedRunIds.has(handle.runId))) {
            const checked = await io.cas<WorldSessionRecord | undefined>(handle, (existing) => {
              assertAgentKey(existing, handle.runId);
              if (existing !== undefined) return done(existing);
              if (requireExisting) return done(undefined);
              const bound = initialRecord(sessionId, startedAt);
              return { kind: "write", record: bound, result: bound };
            });
            if (
              requireExisting &&
              (checked.result === undefined ||
                isSessionEnded(checked.result) ||
                checked.result.channel?.retired === true)
            ) {
              leave();
              const inactive = checked.result ?? initialRecord(sessionId, startedAt);
              const result = report(inactive, false, {
                deliveryId,
                exit: { kind: "ended", output: undefined },
              });
              accept(result, checked.result?.nextLineSeq, undefined, undefined, true);
              return result;
            }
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
          .open(
            sessionId,
            !requireExisting,
            options?.knownNew === true || route.length > 0
              ? {
                  ...(options?.knownNew === true && { knownNew: true }),
                  ...(route.length > 0 && { route }),
                }
              : undefined,
          )
          .catch((error: unknown) => {
            leave();
            throw error;
          });
        if (handle === undefined) {
          leave();
          if (requireExisting) {
            const missing = initialRecord(sessionId, startedAt);
            const result = report(missing, false, {
              deliveryId,
              exit: { kind: "ended", output: undefined },
            });
            accept(result, undefined, undefined, undefined, true);
            return result;
          }
          throw new Error(`WorldActor could not open session "${sessionId}".`);
        }
        let releaseDeliverChannel = config.openEventsChannel?.(handle.runId);
        const takeDeliverChannel = () => {
          const release = releaseDeliverChannel;
          releaseDeliverChannel = undefined;
          return release;
        };
        const releasePendingFeed = io.prepareLocalFeed(handle);
        const attemptKey = `${handle.runId}:${deliveryId}:${crypto.randomUUID()}`;
        const canSpeculateEnqueue = agentKey === undefined || verifiedRunIds.has(handle.runId);
        let claim: Claim;
        let sent: WorldQueueResult | undefined;
        let enqueueError: unknown;
        try {
          if (canSpeculateEnqueue) {
            const [claimResult, enqueueResult] = await Promise.allSettled([
              acquireOrEnqueue(
                sessionId,
                addressed,
                undefined,
                posted,
                false,
                handle,
                requireExisting,
              ),
              enqueueStrict(handle, ...driveWake(sessionId, attemptKey)),
            ]);
            sent = enqueueResult.status === "fulfilled" ? enqueueResult.value : undefined;
            if (claimResult.status === "rejected") {
              takeDeliverChannel()?.();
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
              requireExisting,
            ).catch((error: unknown) => {
              takeDeliverChannel()?.();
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
              })
              .finally(() => {
                takeDeliverChannel()?.();
              });
            leave();
            throw enqueueError;
          }
          if (!claim.acquired) {
            takeDeliverChannel()?.();
            releaseUnusedHold(sent, sessionId);
          }
          if (claim.acquired && claim.takeover !== true) {
            io.beginLocalFeed(handle, claim.record.fence, claim.record.nextLineSeq ?? 0);
          } else if (claim.takeover === true) {
            io.invalidateLocalFeed(handle);
          }
        } finally {
          releasePendingFeed();
        }
        const keys = deliveryDedupeKeysOf(addressed);
        const sameIdKnown =
          claim.record.deliveredIds?.includes(deliveryId) === true ||
          claim.record.pendingInputs.some((entry) => deliveryIdOf(entry) === deliveryId);
        const duplicateWithDifferentId =
          claim.ended !== true &&
          !sameIdKnown &&
          (claim.duplicate === true ||
            claim.record.pendingInputs.some((entry) =>
              deliveryDedupeKeysOf(entry).some((key) => keys.includes(key)),
            ));
        accept(
          report(claim.record, !claim.acquired, { deliveryId }),
          claim.record.nextLineSeq,
          duplicateWithDifferentId
            ? true
            : (claim.duplicate ?? (claim.acquired && !posted ? false : undefined)),
          duplicateWithDifferentId ? true : undefined,
          claim.notActive === true ? true : undefined,
        );
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          driveInRequest(
            sessionId,
            claim,
            local,
            driveOptions(options, startedAt),
            sent,
            takeDeliverChannel(),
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
      userStatePatch,
      ...limits
    } = options;
    const { addressed, deliveryId } = addressDeliveryInput(
      input,
      channelMeta,
      idempotencyKey,
      userStatePatch,
    );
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
      const turn = deliverAttached(
        sessionId,
        addressed,
        limits,
        (accepted, nextLineSeq, duplicate, duplicateWithDifferentId, sessionNotActive) => {
          onAccepted?.({
            ...(duplicate !== undefined && { duplicate }),
            ...(duplicateWithDifferentId === true && { duplicateWithDifferentId: true as const }),
            ...(sessionNotActive === true && { sessionNotActive: true as const }),
            nextLineSeq,
          });
          answer(() => resolve(accepted));
        },
      ).then(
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

  const self: WorldActorRuntime = {
    cancel: controls.cancel,
    clear: (sessionId, deliveryId) =>
      controls.runControl(
        sessionId,
        deliveryId !== undefined ? { deliveryId, kind: "clear" } : "clear",
      ),
    compact: (sessionId, options) =>
      controls.runControl(
        sessionId,
        options?.deliveryId !== undefined
          ? { deliveryId: options.deliveryId, kind: "compact" }
          : "compact",
        options,
      ),
    driveLimits: (sessionId) => getLocal(sessionId)?.limits,
    deliver: (sessionId, input, options) =>
      options?.detached === true
        ? deliverDetached(sessionId, input, options)
        : deliverAttached(sessionId, input, options),
    end: (sessionId, reason, deliveryId) =>
      controls.runControl(sessionId, {
        ...(deliveryId !== undefined && { deliveryId }),
        kind: "end",
        reason,
      }),

    getRecord: readRecord,
    getTurnState: async (sessionId) =>
      projectActiveTurnFromRecord(await readRecord(sessionId), now()),

    async handleQueueMessage(message, meta, options) {
      const rawInput = (message as { readonly input?: unknown } | null)?.input;
      const input = isWakeInput(rawInput) ? rawInput : await resolveBareWakeFromRun(world, message);
      if (input === undefined) return undefined;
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
      return wakeFromQueue(input, meta, options);
    },

    async history(sessionId) {
      const handle = await io.open(sessionId, false);
      if (handle === undefined) return [];
      const { record } = await io.load(handle);
      assertAgentKey(record);
      if (record === undefined) return [];
      const history = await loadHistoryChunks(handle.chunks, record.historyChunkIds);
      return [...history, ...(record.historyTail ?? [])];
    },

    lines,

    registerQueueHandler: (handler = (message, meta) => self.handleQueueMessage(message, meta)) =>
      registerWorldQueueHandler(world, queuePrefixOf(io.topic), handler),

    runIdOf: async (sessionId) => (await io.open(sessionId, false))?.runId,

    scanDueAlarms: async (at = now()) =>
      (await scanWorldAlarmEntries(world, io, at))
        .filter((entry) => entry.agentKey === agentKey)
        .map((entry) => entry.sessionId),

    stream,

    wake: (sessionId, options) =>
      claimed(sessionId, async (local) => {
        const startedAt = now();
        const claim = await acquireOrEnqueue(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveInRequest(sessionId, claim, local, {
          ...driveOptions(options, startedAt),
          priority: "background",
        });
      }),
  };
  return self;
}
