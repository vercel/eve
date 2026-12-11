import type { ModelMessage } from "ai";

import { runCoreStep, type CoreSnapshot } from "#execution/core/core-step.js";
import { runningStepCheckpoint } from "#execution/tool-port/call-executor.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SessionPublication,
  SettledTurn,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  encodeLineBytes,
  isStoredLine,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import { createEventReader, linesOf } from "#protocol/session-lines.js";
import {
  addressDeliveryInput,
  assertContinuationDrivers,
  attachDeliveryIdOnError,
  buildActorReport,
  collectSliceAbortSignal,
  computeCommitTransition,
  createActorControls,
  createLocalSessionRegistry,
  createOpeningCheckpointScheduler,
  createSafeSessionObserver,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_STEPS_PER_SLICE,
  DEFAULT_MAX_STEPS_PER_TURN,
  finishSliceOutcome,
  isSessionEnded,
  observeMailboxForSlice,
  planActorSlice,
  registerDeliveryWaiter,
  rejectFailedWaiters,
  resolveCompletedSliceMeta,
  settleActiveWaiters,
  settleEndedWaiters,
  takeWaiters,
  type ActorDriveState,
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
  canAdmitDuringActiveTurn,
  createInitialSessionRecord,
  deliveryIdOf,
  fromPendingDelivery,
  hasAdmittablePendingInput,
  hasTurnPayload,
  HISTORY_CHUNK_SIZE,
  hydrateHarnessSession,
  isSessionDue,
  isSessionLeaseActive,
  joinSessionContext,
  saveHistoryChunks,
  splitSessionContext,
  type PendingDelivery,
  type SessionAuthRecord,
} from "#hosts/fenced/session-record.js";
import {
  absorb,
  createLineFilter,
  createRunIo,
  queuePrefixOf,
  registerWorldQueueHandler,
  isSuperseded,
  requireFencedWorld,
  TOKEN_PREFIX,
  WORKFLOW_NAME,
  type Cursor,
  type LineWriter,
  type LocalLineFeed,
  type MailboxEntry,
  type Plan,
  type RunHandle,
  type RunIo,
  type StreamSeek,
  type WakeInput,
  type WorldIoConfig,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import type { WorldPort, WorldQueueResult } from "./world-port.js";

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
  extends Omit<FencedActorConfig, "storage" | "lines">, Omit<WorldIoConfig, "world"> {
  readonly world: WorldIoConfig["world"];
  readonly runInRequest?: boolean;
  readonly maxDurationMs?: number;
  readonly handoverReserveMs?: number;
  readonly shutdownSignal?: AbortSignal;
  readonly onShutdown?: (notify: () => void) => (() => void) | void;
  readonly shutdownGraceMs?: number;
  readonly liveProgress?: boolean;
  readonly streamFlushMs?: number;
  readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
  readonly route?: readonly string[];
  readonly rootSessionIdOf?: (sessionId: string) => string | undefined;
  readonly agentKey?: string;
  readonly queueConsumerGroup?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onDetachedSettled?: (result: WorldDeliverResult) => Promise<void> | void;
}

export interface WorldDriveOptions {
  readonly abortSignal?: AbortSignal;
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

export interface WorldDeliverResult extends ActorDeliverResult {
  readonly handover?: true;
}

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
  nextLineSeq?: number;
  limits?: WorldDriveLimits;
  state?: WorldSessionRecord["state"];
  readonly inbox: MailboxEntry[];
}

interface Claim {
  readonly acquired: boolean;
  readonly duplicate?: true;
  readonly ended?: true;
  readonly takeover?: true;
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
  buffered: Buffered[];
  committing: Promise<void>;
  writer?: LineWriter;
  nextSeq: number;
  cut: boolean;
  handedOver: boolean;
  failed: boolean;
  driving: boolean;
  scheduledWake?: number;
}

type SliceResult = Awaited<ReturnType<typeof runCoreStep>>;

type Outcome = Pick<
  WorldDeliverResult,
  "cancelled" | "deliveryId" | "exit" | "handover" | "settledTurn"
>;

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

type Buffered = readonly [
  publication: SessionPublication,
  messages: readonly ModelMessage[] | undefined,
  at: string,
  live?: true,
];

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

function waitForLocalFeed(feed: LocalLineFeed, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      feed.waiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    feed.waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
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

export interface WorldAlarmEntry {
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
        if (record !== undefined && !isSessionEnded(record) && isSessionDue(record, at)) {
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

export async function scanWorldAlarms(
  world: WorldPort,
  io: RunIo,
  at: number,
  agentKey?: string,
): Promise<string[]> {
  const entries = await scanWorldAlarmEntries(world, io, at);
  return entries.filter((entry) => entry.agentKey === agentKey).map((entry) => entry.sessionId);
}

export function createWorldActorRuntime(config: WorldActorConfig): WorldActorRuntime {
  const specVersion = requireFencedWorld(config.world);
  const { world } = config;
  const {
    claimed,
    forget,
    get: getLocal,
  } = createLocalSessionRegistry<LocalSession>(() => ({
    cancelling: false,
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
  const maxStepsPerSlice = config.maxStepsPerSlice ?? DEFAULT_MAX_STEPS_PER_SLICE;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const reserveMs = config.handoverReserveMs ?? DEFAULT_HANDOVER_RESERVE_MS;
  const runInRequest = config.runInRequest ?? true;
  const liveProgress = config.liveProgress ?? true;
  const now = config.now ?? (() => Date.now());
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

  async function acquireOrEnqueueWithHandle(
    handle: RunHandle,
    sessionId: string,
    input?: PendingDelivery,
    cancel?: true,
    alreadyPosted = false,
    onlyIfDue = false,
  ): Promise<Claim | undefined> {
    const id = deliveryIdOf(input);
    let posted = alreadyPosted;
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const outcome = await io.cas<Claim | "post" | undefined>(handle, (existing) => {
        if (existing === undefined && input === undefined) return done(undefined);
        assertAgentKey(existing);
        if (existing !== undefined && isSessionEnded(existing)) {
          return done({ acquired: false, ended: true, record: existing });
        }
        const ts = now();
        const current = existing ?? initialRecord(sessionId, ts);
        const active = isSessionLeaseActive(current, ts);
        const queued =
          id !== undefined && current.pendingInputs.some((pending) => deliveryIdOf(pending) === id);
        const delivered = id !== undefined && current.deliveredIds?.includes(id) === true;
        if (delivered || (!posted && queued && active)) {
          return done({
            acquired: false,
            ...(!posted && { duplicate: true as const }),
            record: current,
          });
        }
        const pendingInputs =
          input === undefined || queued ? current.pendingInputs : [...current.pendingInputs, input];
        if (active) {
          const requestCancel =
            cancel === true && current.ownerId !== ownerId && current.cancelRequested !== true;
          if ((input !== undefined && !queued) || requestCancel) return done("post");
          return done({ acquired: false, record: { ...current, pendingInputs } });
        }
        if (onlyIfDue && !isSessionDue(current, ts)) {
          return done({ acquired: false, record: current });
        }
        const record = leaseFor(handle, { ...current, pendingInputs }, ts);
        return {
          kind: "write",
          record,
          result: { acquired: true, record, ...takeoverOf(current) },
        };
      });
      if (outcome.result !== "post") {
        return claimOf(handle, { result: outcome.result, written: outcome.written });
      }
      await io.post(
        handle,
        input === undefined ? { kind: "cancel" } : { input, kind: "input" },
        id,
      );
      posted = true;
    }
    throw new Error(`Failed to enqueue into WorldActor session "${sessionId}".`);
  }

  async function acquireOrEnqueue(
    sessionId: string,
    input?: PendingDelivery,
    cancel?: true,
    alreadyPosted = false,
    onlyIfDue = false,
  ): Promise<Claim | undefined> {
    const handle = await io.open(sessionId, input !== undefined);
    if (handle === undefined) return undefined;
    return acquireOrEnqueueWithHandle(handle, sessionId, input, cancel, alreadyPosted, onlyIfDue);
  }

  async function acquireForControl(sessionId: string): Promise<Claim> {
    const handle = (await io.open(sessionId, true))!;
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

  const report = (
    record: WorldSessionRecord,
    queuedOnly: boolean,
    outcome?: Outcome,
  ): WorldDeliverResult => ({
    ...buildActorReport(record, queuedOnly, now(), outcome),
    ...(outcome?.handover === true && { handover: true as const }),
  });

  const observe = createSafeSessionObserver(config.onEvent, log);

  const controls = createActorControls(
    claimed,
    forget,
    now,
    acquireForControl,
    (id) => acquireOrEnqueue(id, undefined, true),
    (id, claim, local) => driveInRequest(id, claim, local, driveOptions(undefined, now())),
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
    if (claim.takeover === true) io.invalidateLocalFeed(handle);
    const fenced = claim.takeover === true ? await io.fenceStream(handle, record.fence) : undefined;
    const allocated = Math.max(record.nextLineSeq ?? 0, fenced?.next ?? 0);
    const prevSeek = io.confirmedSeek(handle, record.fence - 1);
    const confirmedThrough = prevSeek?.seq ?? 0;
    const start =
      fenced?.next ?? Math.min(Math.max(pending[0]?.seq ?? allocated, confirmedThrough), allocated);
    const baseSeek = record.streamSeek;
    const startChunkIndex =
      fenced !== undefined
        ? fenced.chunkIndex
        : prevSeek !== undefined && prevSeek.seq === start
          ? prevSeek.chunkIndex
          : baseSeek !== undefined && start >= baseSeek.seq
            ? baseSeek.chunkIndex + (start - baseSeek.seq)
            : start;
    const initialSeek: StreamSeek | undefined =
      fenced !== undefined
        ? { chunkIndex: fenced.chunkIndex, epoch: record.fence, seq: fenced.next }
        : undefined;
    const feed =
      claim.takeover === true ? undefined : io.beginLocalFeed(handle, record.fence, start);
    const writer = io.createLineWriter(handle, record.fence, start, startChunkIndex, {
      feed,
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
        (!hasAdmittablePendingInput(late) && late.cancelRequested !== true)
      ) {
        return late;
      }
      return writeOwned({
        ...late,
        leaseExpiresAt: now() + leaseMs,
        ownerId,
        updatedAt: now(),
      }).catch(() => next);
    };

    const heartbeat = setInterval(
      () => {
        run.committing = run.committing
          .then(async () => {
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
            if (local.fence === fence && slice !== undefined && local.slice === slice) {
              observeMailbox(run.record);
            }
          })
          .catch((error: unknown) => {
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

    return { cutoff, observeMailbox, release, stop: () => clearInterval(heartbeat), writeOwned };
  }

  type Lease = ReturnType<typeof leaseControl>;

  function waiterSettlement(run: DriveRun) {
    const { fence, local } = run;
    const resolveTaken = (id: string, result: WorldDeliverResult) => {
      for (const waiter of takeWaiters(local, id)) waiter.resolve(result);
    };

    return {
      settle: (exit: StepOutcome, final: boolean) => settleActiveWaiters(run, exit, final, now()),
      settleEnded: (outcome: StepOutcome) => settleEndedWaiters(run, outcome, now()),
      settleHandover(exit: StepOutcome): WorldDeliverResult {
        for (const id of run.takenIds) {
          resolveTaken(id, report(run.record, false, { deliveryId: id, exit, handover: true }));
        }
        for (const [id, waiters] of local.waiters) {
          const result = report(run.record, true, { deliveryId: id, handover: true });
          for (const waiter of waiters) if (waiter.fence === fence) waiter.resolve(result);
          local.waiters.delete(id);
        }
        for (const pending of local.controls.splice(0)) {
          pending.resolve(report(run.record, false, { exit, handover: true }));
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
      run.record = await lease.writeOwned({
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
      });
      if (!drive.inDelivery) {
        await enqueueQuietly(handle, wakeInput(sessionId, "handover"), { delaySeconds: 0 });
      }
      const result = settlement.settleHandover(exit);
      stopDriving(run);
      return result;
    };

    const abandon = async (error: unknown) => {
      stopDriving(run);
      run.writer?.stop();
      run.failed = true;
      if (local.driving === 0) local.slice = local.steering = undefined;
      settlement.rejectFailed(error);
      await run.committing.catch(() => undefined);
      if (!run.leaseLost.signal.aborted && !run.cut && run.record.ownerId === ownerId) {
        await io
          .write(handle, run.cursor, {
            ...absorb(run.record, local.inbox.splice(0)),
            leaseExpiresAt: undefined,
            linesDirty: true,
            nextLineSeq: Math.max(run.nextSeq, run.record.nextLineSeq ?? 0),
            ownerId: undefined,
            updatedAt: now(),
          })
          .catch(() => undefined);
      }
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
              record.cancelRequested === true ||
              (record.wakeAt !== undefined && record.wakeAt !== run.scheduledWake))));
      if (owesWake) {
        await enqueueQuietly(handle, wakeInput(sessionId, "backstop"), {
          delaySeconds: abnormal ? Math.max(1, Math.ceil(leaseMs / 1000)) : 0,
        });
      }
      stopDriving(run);
      if (local.driving === 0) {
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
    const opening = createOpeningCheckpointScheduler(
      () => run.buffered.at(-1)?.[3] === true,
      (error) =>
        log.warn("an opening checkpoint failed; the drive stops at its next commit", {
          error,
          fence,
          sessionId,
        }),
    );

    const onEvent =
      (isOpen: () => boolean) =>
      async (publication: SessionPublication, messages?: readonly ModelMessage[]) => {
        if (!isOpen() || run.cut) return;
        if (Array.isArray(publication)) {
          run.buffered.push([publication, messages, new Date(now()).toISOString()]);
          return;
        }
        if (liveProgress && run.buffered.length > 0) {
          run.buffered.push([publication, messages, new Date(now()).toISOString(), true]);
          opening.openSoon(runningStepCheckpoint());
          return;
        }
        if (liveProgress) {
          const seq = run.nextSeq;
          run.nextSeq += 1;
          const [line] = linesOf(eventsOf(publication), new Date(now()).toISOString());
          run.writer!.put(seq, lineJson(line!));
        }
        return observe(sessionId, publication, messages);
      };

    const react = async (
      snapshot: CoreSnapshot,
      events: readonly ReturnType<typeof eventsOf>[],
    ) => {
      await snapshot.react(events.flat()).catch((error: unknown) => {
        log.warn("the harness event handlers failed", { error, sessionId });
      });
    };

    const commit = (
      snapshot: CoreSnapshot,
      runnable: boolean,
      wakeAt: number | undefined,
      turnSteps: WorldSessionRecord["turnSteps"],
      sliceEnd: boolean,
      cancelled?: true,
    ): Promise<void> => {
      if (run.cut) return Promise.reject(lostLease(run));
      const flushed = run.buffered;
      run.buffered = [];
      const events = flushed.flatMap(([publication, , , live]) =>
        live === true ? [] : [eventsOf(publication)],
      );
      const ts = now();
      const lines = flushed.flatMap(([publication, , at]) => linesOf(eventsOf(publication), at));
      const first = run.nextSeq;
      run.nextSeq += lines.length;
      const staged = lines.map((line, index) => ({ line, seq: first + index }));
      const projection = storedProjection(snapshot.session.state);
      const ended = projection.view.session.status === "ended";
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
        const latest = absorb(run.record, local.inbox.splice(0));
        const nextContext = splitSessionContext(snapshot.serializedContext);
        const { cancelRequested, deliveredIds, leased, pendingInputs } = computeCommitTransition(
          latest,
          run.taken,
          projection,
          runnable,
          ended,
          cancelled,
          local.controls.length,
          false,
          snapshot.session.state,
          nextContext,
        );
        local.auth = nextContext.auth;
        local.state = snapshot.session.state;
        const confirmedBefore = run.writer!.confirmed();
        const earliestStaged =
          latest.stagedLines?.find(({ seq }) => seq >= confirmedBefore)?.seq ?? first;
        if (!leased && confirmedBefore < earliestStaged) {
          await run.writer!.flush();
        }
        const confirmed = run.writer!.confirmed();
        const streamSeek = advanceStreamSeek(latest.streamSeek, run.writer!.confirmedSeek());
        const stagedLines = [
          ...(latest.stagedLines?.filter(({ seq }) => seq >= confirmed && seq < first) ?? []),
          ...staged.filter(({ seq }) => seq >= confirmed),
        ];
        const next: WorldSessionRecord = {
          ...(latest.agentKey !== undefined && { agentKey: latest.agentKey }),
          ...(nextContext.auth !== undefined && { auth: nextContext.auth }),
          cancelRequested,
          compaction: snapshot.session.compaction,
          consecutiveCutoffs: sliceEnd ? undefined : latest.consecutiveCutoffs,
          continuationToken: snapshot.session.continuationToken,
          ...(snapshot.session.outputSchema !== undefined && {
            outputSchema: snapshot.session.outputSchema,
          }),
          deliveredIds,
          fence,
          ...(nextContext.harnessState !== undefined && { harnessState: nextContext.harnessState }),
          hasRunnableWork: !ended && runnable ? true : undefined,
          historyChunkIds,
          historyTail: sealed < history.length ? history.slice(sealed) : undefined,
          leaseExpiresAt: leased ? ts + leaseMs : undefined,
          linesClosed: ended ? true : latest.linesClosed,
          nextLineSeq: run.nextSeq,
          ownerId: leased ? ownerId : undefined,
          pendingInputs,
          ...(nextContext.reactions !== undefined && { reactions: nextContext.reactions }),
          ...(latest.rootSessionId !== undefined && { rootSessionId: latest.rootSessionId }),
          schemaVersion: latest.schemaVersion,
          sessionId,
          stagedLines: stagedLines.length > 0 ? stagedLines : undefined,
          ...(streamSeek !== undefined && { streamSeek }),
          state: snapshot.session.state,
          turnSteps: ended ? undefined : turnSteps,
          updatedAt: ts,
          ...(nextContext.userState !== undefined && { userState: nextContext.userState }),
          wakeAt: ended ? undefined : wakeAt,
        };
        const unchanged = staged.length === 0 && sameDurableState(latest, next);
        if (!ended && next.wakeAt !== undefined) await scheduler.scheduleAlarm(next, true);
        run.record = await lease.release(unchanged ? latest : await lease.writeOwned(next));
        local.nextLineSeq = run.record.nextLineSeq ?? local.nextLineSeq;
        lease.observeMailbox(run.record);
        run.taken = undefined;
        for (const { line, seq } of staged) run.writer!.put(seq, lineJson(line));
        if (run.record.ownerId !== ownerId) await scheduler.scheduleAlarm(run.record);
        if (ended) {
          await run.writer!.flush();
          await world.streams.close(handle.runId, handle.streamName);
          io.endLocalFeed(handle, fence, true);
        }
        if (config.onEvent !== undefined && flushed.length > 0) {
          const context = { beforeView: storedProjection(previous.state).view };
          for (const [publication, messages] of flushed) {
            await observe(sessionId, publication, messages, context);
          }
        }
        await react(snapshot, events);
      });
      return run.committing;
    };

    return { closeOpening: opening.close, commit, onEvent };
  }

  type SliceStream = ReturnType<typeof sliceStream>;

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

  async function executeSlice(
    run: DriveRun,
    lease: Lease,
    stream: SliceStream,
    plan: ActorSlicePlan,
    session: HarnessSession,
    serializedContext: Record<string, unknown> | undefined,
  ): Promise<"cut" | SliceResult> {
    const { local } = run;
    local.slice = new AbortController();
    local.steering = new AbortController();
    let sliceOpen = true;
    const cutoff = lease.cutoff();
    const running = runCoreStep({
      abortSignal: collectSliceAbortSignal(run, plan, run.leaseLost.signal, run.drive.claimSignal),
      agent: config.agent,
      capabilities: config.capabilities,
      checkpoint: async (snapshot) => {
        if (run.cut) throw lostLease(run);
        if (sliceOpen) await stream.commit(snapshot, true, undefined, run.record.turnSteps, false);
      },
      continuations: config.continuations,
      control: plan.control,
      externalUsage: config.externalUsage,
      hostPorts: config.hostPorts,
      input: fromPendingDelivery(run.taken),
      maxSteps: maxStepsPerSlice,
      now,
      onEvent: stream.onEvent(() => sliceOpen),
      priority: run.drive.priority,
      resolveModel: config.resolveModel,
      serializedContext,
      session,
      steeringSignal: local.steering.signal,
      stop: plan.stop,
      tools: config.tools,
    }).finally(() => {
      sliceOpen = false;
      stream.closeOpening();
    });
    let raced: SliceResult | "cut";
    try {
      raced = await Promise.race([running, cutoff.reached]);
    } finally {
      cutoff.dispose();
    }
    if (raced === "cut") {
      run.cut = true;
      sliceOpen = false;
      local.slice?.abort();
      running.catch(() => undefined);
    }
    local.slice = local.steering = undefined;
    return raced;
  }

  async function commitSlice(
    run: DriveRun,
    stream: SliceStream,
    plan: ActorSlicePlan,
    slice: SliceResult,
  ) {
    const { local } = run;
    if (plan.stop === "cancel" || slice.cancelled === true) local.cancelling = false;
    const { after, afterTurnId, latestTurnId, turnSteps } = resolveCompletedSliceMeta(
      run,
      plan,
      slice.session.state,
      slice.stepsRun,
    );
    const stepWakeAt = slice.outcome.kind === "waiting" ? slice.outcome.wakeAt : undefined;
    const effectiveWakeAt =
      stepWakeAt !== undefined && slice.idleWakeAt !== undefined
        ? Math.min(stepWakeAt, slice.idleWakeAt)
        : (stepWakeAt ?? slice.idleWakeAt);
    await stream.commit(
      slice,
      slice.outcome.kind === "continue",
      effectiveWakeAt,
      turnSteps,
      true,
      slice.cancelled,
    );
    const turn = finishSliceOutcome(
      run,
      afterTurnId,
      latestTurnId,
      slice.outcome,
      slice.cancelled,
      now(),
    );
    return { ended: after.view.session.status === "ended", turn };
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
      buffered: [],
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
    const settlement = waiterSettlement(run);
    const scheduler = wakeScheduler(run, lease, settlement);
    const stream = sliceStream(run, lease, scheduler);

    try {
      const opened = await openWriter(handle, claim);
      run.writer = opened.writer;
      run.nextSeq = opened.allocated;
      let session = await hydrate(handle, run.record);
      assertContinuationDrivers(sessionId, session.state, config.continuations);
      let serializedContext = joinSessionContext(run.record);
      let settledTurn: SettledTurn | undefined;

      while (true) {
        if (
          shuttingDown &&
          (run.record.pendingInputs.length > 0 ||
            run.record.hasRunnableWork === true ||
            run.record.cancelRequested === true)
        ) {
          return await scheduler.handOver({ kind: "continue" }, "deadline");
        }
        const plan = planSlice(run, session);
        const slice = await executeSlice(run, lease, stream, plan, session, serializedContext);
        if (slice === "cut") return await scheduler.handOver({ kind: "continue" }, "cutoff");
        const { ended, turn } = await commitSlice(run, stream, plan, slice);
        session = slice.session;
        serializedContext = joinSessionContext(run.record);
        settledTurn = turn ?? settledTurn;
        if (!ended && run.record.ownerId !== ownerId && local.inbox.length > 0) {
          run.committing = run.committing.then(async () => {
            run.record = await lease.release(run.record);
          });
          await run.committing;
        }
        const released = run.record.ownerId !== ownerId;
        if (released) {
          await run.writer!.flush().catch((error: unknown) => {
            log.warn("a released session's stream lines are still unwritten", { error, sessionId });
          });
        }
        settlement.settle(slice.outcome, released);
        if (ended) settlement.settleEnded(slice.outcome);
        if (local.waiters.size > 0 && (run.record.deliveredIds?.length ?? 0) > 0) {
          const delivered = new Set(run.record.deliveredIds);
          const pendingIds = new Set(
            (run.record.pendingInputs ?? []).flatMap((item) =>
              (item.deliveries ?? []).map((entry) => entry.deliveryId),
            ),
          );
          for (const id of Array.from(local.waiters.keys())) {
            if (!delivered.has(id) || pendingIds.has(id) || run.takenIds.has(id)) continue;
            const dupResult: WorldDeliverResult = {
              ...report(run.record, false, { deliveryId: id }),
              duplicate: true,
            };
            for (const w of takeWaiters(local, id)) w.resolve(dupResult);
          }
        }
        if (released && (ended || local.inbox.length === 0)) {
          stopDriving(run);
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

  const releaseUnusedHold = (sent: WorldQueueResult | undefined, sessionId: string) => {
    const hold = sent?.experimental_hold;
    if (hold?.status === "held") {
      void hold
        .consume(async () => undefined)
        .catch((error: unknown) => {
          log.warn("failed to release unused WorldActor queue hold", { error, sessionId });
        });
    }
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
        (await enqueueQuietly(handle, wakeInput(sessionId, "drive"), {
          experimental_hold: config.queueConsumerGroup
            ? { consumerGroup: config.queueConsumerGroup }
            : true,
          idempotencyKey: `drive:${handle.runId}:${claim.record.fence}`,
        }));
      const hold = sent?.experimental_hold;
      if (hold?.status === "held") {
        let result!: WorldDeliverResult;
        await hold.consume(async () => {
          result = await driveClaimed(sessionId, claim, local, { ...drive, inDelivery: true });
          return result.handover === true ? { timeoutSeconds: 0 } : undefined;
        });
        return result;
      }
      return driveClaimed(sessionId, claim, local, drive);
    }
    if (preSent !== undefined) {
      return await driveClaimed(sessionId, claim, local, drive);
    }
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
    let cursor = startIndex;
    if (follow && verifiedRunIds.has(handle.runId)) {
      const feed = io.localLineFeed(handle);
      const canUseFeed =
        feed !== undefined &&
        cursor >= feed.firstSeq &&
        (feed.active ||
          (feed.nextSeq > cursor && io.cachedView(handle)?.record?.fence === feed.epoch));
      if (canUseFeed) {
        while (!signal?.aborted) {
          while (cursor < feed.nextSeq) {
            const entry = feed.lines.get(cursor);
            cursor += 1;
            if (entry === undefined) continue;
            const parsed: unknown = JSON.parse(entry.json);
            if (isStoredLine(parsed)) yield { epoch: entry.epoch, line: parsed, seq: entry.seq };
            if (signal?.aborted) return;
          }
          if (feed.closed) return;
          if (!feed.active) break;
          await waitForLocalFeed(feed, signal);
        }
        if (signal?.aborted) return;
      }
    }
    const seek = io.cachedView(handle)?.record?.streamSeek ?? loadedRecord?.streamSeek;
    const canSeek = follow && seek !== undefined && cursor >= seek.seq;
    const filter = createLineFilter(
      sessionId,
      canSeek ? { epoch: seek.epoch, next: seek.seq } : undefined,
    );
    for await (const entry of io.readStream(handle, {
      follow,
      signal,
      ...(canSeek && { startChunk: seek.chunkIndex }),
    })) {
      if (!filter.accept(entry) || entry.kind !== "line" || entry.seq < cursor) continue;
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
    accept: (accepted: WorldDeliverResult, nextLineSeq?: number) => void = (
      _accepted,
      nextLineSeq,
    ) => options?.onAccepted?.({ nextLineSeq }),
  ): Promise<WorldDeliverResult> {
    return claimed(sessionId, async (local) => {
      const startedAt = now();
      const { addressed, deliveryId } = addressDeliveryInput(input);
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
          const handle = (await io.open(sessionId, true))!;
          if (local.driving === 0 && !verifiedRunIds.has(handle.runId)) {
            await io.cas(handle, (existing) => {
              assertAgentKey(existing, handle.runId);
              if (existing !== undefined) return done(existing);
              const bound = initialRecord(sessionId, startedAt);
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
        accept(
          {
            deliveryId,
            fence: local.fence ?? 0,
            openInteractionIds: [],
            queuedOnly: false,
            sessionId,
            status: "running",
          },
          local.nextLineSeq,
        );
      } else {
        const handle = await io.open(sessionId, true).catch((error: unknown) => {
          leave();
          throw error;
        });
        if (handle === undefined) {
          leave();
          throw new Error(`WorldActor could not open session "${sessionId}".`);
        }
        const attemptKey = `${handle.runId}:${deliveryId}:${crypto.randomUUID()}`;
        const holdEnabled = world.capabilities?.experimental_queueHold === true;
        const enqueuePromise = holdEnabled
          ? enqueueStrict(handle, wakeInput(sessionId, "drive"), {
              experimental_hold: config.queueConsumerGroup
                ? { consumerGroup: config.queueConsumerGroup }
                : true,
              idempotencyKey: `drive:${attemptKey}`,
            })
          : enqueueStrict(handle, wakeInput(sessionId, "backstop"), {
              delaySeconds: Math.max(1, Math.ceil(leaseMs / 1000)),
              idempotencyKey: `backstop:${attemptKey}`,
            });
        const [claimResult, enqueueResult] = await Promise.allSettled([
          acquireOrEnqueueWithHandle(handle, sessionId, addressed, undefined, posted),
          enqueuePromise,
        ]);
        if (claimResult.status === "rejected") {
          if (enqueueResult.status === "fulfilled") {
            releaseUnusedHold(enqueueResult.value, sessionId);
          }
          leave();
          throw claimResult.reason;
        }
        const claim = claimResult.value;
        if (claim === undefined) {
          if (enqueueResult.status === "fulfilled") {
            releaseUnusedHold(enqueueResult.value, sessionId);
          }
          leave();
          throw new Error(`WorldActor could not open session "${sessionId}".`);
        }
        if (claim.acquired && enqueueResult.status === "rejected") {
          await io
            .write(handle, claim.cursor!, {
              ...claim.record,
              ...(claim.takeover === true && { linesDirty: true as const }),
              leaseExpiresAt: undefined,
              ownerId: undefined,
              updatedAt: now(),
            })
            .catch(() => undefined);
          leave();
          throw enqueueResult.reason;
        }
        if (!claim.acquired && enqueueResult.status === "fulfilled") {
          releaseUnusedHold(enqueueResult.value, sessionId);
        }
        if (claim.acquired && claim.takeover !== true) {
          io.beginLocalFeed(handle, claim.record.fence, claim.record.nextLineSeq ?? 0);
        }
        accept(report(claim.record, !claim.acquired, { deliveryId }), claim.record.nextLineSeq);
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          const sent = enqueueResult.status === "fulfilled" ? enqueueResult.value : undefined;
          driveInRequest(sessionId, claim, local, driveOptions(options, startedAt), sent).catch(
            (error: unknown) => {
              io.endLocalFeed(handle, claim.record.fence);
              leave();
              waiter.reject(error);
            },
          );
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
    const { abortSignal, detached: _detached, onAccepted, ...limits } = options;
    const { addressed, deliveryId } = addressDeliveryInput(input);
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

  const self: WorldActorRuntime = {
    cancel: controls.cancel,
    clear: (sessionId) => controls.runControl(sessionId, "clear"),
    compact: (sessionId, options) => controls.runControl(sessionId, "compact", options),
    driveLimits: (sessionId) => getLocal(sessionId)?.limits,
    deliver: (sessionId, input, options) =>
      options?.detached === true
        ? deliverDetached(sessionId, input, options)
        : deliverAttached(sessionId, input, options),
    end: (sessionId, reason) => controls.runControl(sessionId, { kind: "end", reason }),

    getRecord: readRecord,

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
      return wakeFromQueue(input, meta, options);
    },

    async history(sessionId) {
      const handle = await io.open(sessionId, false);
      if (handle === undefined) return [];
      const { record } = await io.load(handle);
      assertAgentKey(record);
      return record === undefined ? [] : (await hydrate(handle, record)).history;
    },

    lines,

    registerQueueHandler: (handler = (message, meta) => self.handleQueueMessage(message, meta)) =>
      registerWorldQueueHandler(world, queuePrefixOf(io.topic), handler),

    runIdOf: async (sessionId) => (await io.open(sessionId, false))?.runId,

    scanDueAlarms: (at = now()) => scanWorldAlarms(world, io, at, agentKey),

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
