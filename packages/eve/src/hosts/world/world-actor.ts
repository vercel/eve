import type { ModelMessage } from "ai";

import {
  runCoreStep,
  type CoreControl,
  type CoreSnapshot,
  type CoreStop,
} from "#execution/core-step.js";
import { runningStepCheckpoint } from "#execution/tool-port/call-executor.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { eventsOf } from "#harness/publication.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SessionPublication,
  SettledTurn,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#internal/logging.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  encodeLineBytes,
  isStoredLine,
  type StoredLine,
  type UserPart,
} from "#protocol/session-events/envelope.js";
import { createEventReader, linesOf } from "#protocol/session-lines.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type {
  ActorDeliverResult,
  FencedActorConfig,
  FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import type { StoredEventStreamOptions } from "#hosts/fenced/session-lines.js";
import {
  createInitialSessionRecord,
  deliveryIdOf,
  deriveSessionStatus,
  HISTORY_CHUNK_SIZE,
  hydrateHarnessSession,
  isSessionDue,
  isSessionLeaseActive,
  saveHistoryChunks,
} from "#hosts/fenced/session-record.js";
import {
  absorb,
  createLineFilter,
  createRunIo,
  httpQueueHandler,
  queuePrefixOf,
  registerWorldQueueHandler,
  isSuperseded,
  requireFencedWorld,
  TOKEN_PREFIX,
  WORKFLOW_NAME,
  type Cursor,
  type LineWriter,
  type MailboxEntry,
  type Plan,
  type RunHandle,
  type RunIo,
  type WakeInput,
  type WorldIoConfig,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import type { WorldPort, WorldQueueResult } from "./world-port.js";

const log = createLogger("execution.world-actor");

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_STEPS_PER_SLICE = 1;
const DEFAULT_MAX_STEPS_PER_TURN = 50;
const DEFAULT_HANDOVER_RESERVE_MS = 30_000;
const MAX_CONSECUTIVE_CUTOFFS = 3;
const MAX_QUEUE_DELAY_SECONDS = 23 * 60 * 60;
const DELIVERED_ID_LIMIT = 256;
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
  readonly liveProgress?: boolean;
  readonly streamFlushMs?: number;
  readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
  readonly route?: readonly string[];
  readonly agentKey?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly onDetachedSettled?: (result: WorldDeliverResult) => Promise<void> | void;
}

export interface WorldDriveOptions {
  readonly abortSignal?: AbortSignal;
  readonly onAccepted?: () => void;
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
  createQueueHandler(): WorldQueueHandler;
  createHttpQueueHandler(handler?: WorldQueueHandler): (request: Request) => Promise<Response>;
  handleQueue(request: Request): Promise<Response>;
  registerQueueHandler(handler?: WorldQueueHandler): boolean;
  history(sessionId: string): Promise<readonly HarnessModelMessage[]>;
  driveLimits(sessionId: string): WorldDriveLimits | undefined;
  readonly queueTopic: string;
  readonly world: WorldPort;
}

interface Waiter {
  fence?: number;
  readonly resolve: (result: WorldDeliverResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

interface ControlRequest {
  readonly control: CoreControl;
  readonly resolve: (result: WorldDeliverResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

interface LocalSession {
  claims: number;
  driving: number;
  fence?: number;
  limits?: WorldDriveLimits;
  cancelling: boolean;
  slice?: AbortController;
  steering?: AbortController;
  readonly inbox: MailboxEntry[];
  readonly controls: ControlRequest[];
  readonly waiters: Map<string, Set<Waiter>>;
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
}

interface DriveRun {
  readonly sessionId: string;
  readonly handle: RunHandle;
  readonly fence: number;
  readonly local: LocalSession;
  readonly drive: Drive;
  readonly leaseLost: AbortController;
  readonly takenIds: Set<string>;
  readonly turnOf: Map<string, string>;
  readonly settledOf: Map<string, Outcome>;
  cursor: Cursor;
  record: WorldSessionRecord;
  knownInputs: ReadonlySet<string | undefined>;
  taken?: HarnessStepInput;
  activeControl?: ControlRequest;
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

function isSessionEnded(record: WorldSessionRecord | undefined): boolean {
  return (
    record?.state !== undefined && storedProjection(record.state).view.session.status === "ended"
  );
}

function textPartsOf(message: HarnessStepInput["message"]): UserPart[] {
  return typeof message === "string" ? [{ kind: "text", text: message }] : [];
}

function takeWaiters(local: LocalSession, id: string): ReadonlySet<Waiter> {
  const waiters = local.waiters.get(id) ?? new Set();
  local.waiters.delete(id);
  return waiters;
}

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

const hydrate = (handle: RunHandle, record: WorldSessionRecord): Promise<HarnessSession> =>
  hydrateHarnessSession(handle.chunks, record, record.historyTail);

function sameDurableState(before: WorldSessionRecord, after: WorldSessionRecord): boolean {
  const durable = ({
    leaseExpiresAt: _lease,
    stagedLines: _lines,
    updatedAt: _updated,
    ...rest
  }: WorldSessionRecord) => JSON.stringify(rest);
  return durable(before) === durable(after);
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

export async function scanWorldAlarms(world: WorldPort, io: RunIo, at: number): Promise<string[]> {
  const due: string[] = [];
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
          due.push(sessionId);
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
  const io = createRunIo(config, specVersion);
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const maxStepsPerSlice = config.maxStepsPerSlice ?? DEFAULT_MAX_STEPS_PER_SLICE;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const reserveMs = config.handoverReserveMs ?? DEFAULT_HANDOVER_RESERVE_MS;
  const runInRequest = config.runInRequest ?? true;
  const liveProgress = config.liveProgress ?? true;
  const now = config.now ?? (() => Date.now());
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const route = config.route ?? [];
  const locals = new Map<string, LocalSession>();
  const { agentKey } = config;

  const assertAgentKey = (record: WorldSessionRecord | undefined) => {
    if (record === undefined || record.agentKey === agentKey) return;
    if (record.agentKey === undefined && record.fence === 0) return;
    throw new WorldAgentKeyMismatchError(record.sessionId);
  };

  const initialRecord = (sessionId: string, ts: number): WorldSessionRecord => ({
    ...createInitialSessionRecord(sessionId, ts),
    ...(agentKey !== undefined && { agentKey }),
  });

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

  const localOf = (sessionId: string): LocalSession => {
    let local = locals.get(sessionId);
    if (local === undefined) {
      local = {
        cancelling: false,
        claims: 0,
        controls: [],
        driving: 0,
        inbox: [],
        waiters: new Map(),
      };
      locals.set(sessionId, local);
    }
    return local;
  };

  const forget = (sessionId: string, local: LocalSession) => {
    if (
      local.claims === 0 &&
      local.driving === 0 &&
      local.waiters.size === 0 &&
      local.controls.length === 0
    ) {
      locals.delete(sessionId);
    }
  };

  const claimed = async <T>(sessionId: string, run: (local: LocalSession) => Promise<T>) => {
    const local = localOf(sessionId);
    local.claims += 1;
    try {
      return await run(local);
    } finally {
      local.claims -= 1;
      forget(sessionId, local);
    }
  };

  const claimOf = (
    handle: RunHandle,
    outcome: {
      readonly result: Claim | undefined;
      readonly written?: { cursor: Cursor; record: WorldSessionRecord };
    },
  ): Claim | undefined =>
    outcome.result === undefined
      ? undefined
      : outcome.written === undefined
        ? { ...outcome.result, handle }
        : {
            ...outcome.result,
            cursor: outcome.written.cursor,
            handle,
            record: outcome.written.record,
          };

  const leaseFor = (current: WorldSessionRecord, ts: number): WorldSessionRecord => ({
    ...current,
    ...(agentKey !== undefined && { agentKey }),
    fence: current.fence + 1,
    leaseExpiresAt: ts + leaseMs,
    ownerId,
    updatedAt: ts,
  });

  const takeoverOf = (current: WorldSessionRecord) =>
    current.ownerId !== undefined || current.linesDirty === true ? { takeover: true as const } : {};

  async function acquireOrEnqueue(
    sessionId: string,
    input?: HarnessStepInput,
    cancel?: true,
    alreadyPosted = false,
    onlyIfDue = false,
  ): Promise<Claim | undefined> {
    const handle = await io.open(sessionId, input !== undefined);
    if (handle === undefined) return undefined;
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
        const record = leaseFor({ ...current, pendingInputs }, ts);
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
      const record = leaseFor(current, ts);
      return { kind: "write", record, result: { acquired: true, record, ...takeoverOf(current) } };
    });
    return claimOf(handle, outcome)!;
  }

  const report = (
    record: WorldSessionRecord,
    queuedOnly: boolean,
    outcome?: Outcome,
  ): WorldDeliverResult => {
    const openInteractionIds = openRequests(storedProjection(record.state).view).map(
      (request) => request.interactionId,
    );
    return {
      ...outcome,
      fence: record.fence,
      openInteractionIds,
      queuedOnly,
      sessionId: record.sessionId,
      status: deriveSessionStatus(record, openInteractionIds.length, now()),
      ...(record.wakeAt !== undefined && { wakeAt: record.wakeAt }),
    };
  };

  const reportUnacquired = (claim: {
    readonly record: WorldSessionRecord;
    readonly ended?: true;
  }) =>
    report(
      claim.record,
      false,
      claim.ended === true ? { exit: { kind: "ended", output: undefined } } : undefined,
    );

  const observe = async (
    sessionId: string,
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
    context?: { readonly beforeView: ReturnType<typeof storedProjection>["view"] },
  ) => {
    try {
      await config.onEvent?.(sessionId, publication, messages, context);
    } catch (error) {
      log.warn("a session observer failed", { error, sessionId });
    }
  };

  const missingDriver = (state: WorldSessionRecord["state"]) =>
    (sessionView(storedProjection(state), state).turn.continuations ?? []).find(
      ({ kind }) => config.continuations?.some((driver) => driver.kind === kind) !== true,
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

  const enqueueQuietly = async (
    handle: RunHandle,
    input: WakeInput,
    options: Parameters<typeof io.enqueue>[2],
  ): Promise<WorldQueueResult | undefined> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await io.enqueue(handle, input, options);
      } catch (error) {
        if (attempt >= QUEUE_SEND_ATTEMPTS) {
          log.warn("a WorldActor queue send failed", {
            error,
            reason: input.reason,
            sessionId: input.sessionId,
          });
          return undefined;
        }
      }
    }
  };

  async function openWriter(handle: RunHandle, claim: Claim) {
    const { record } = claim;
    const pending = record.stagedLines ?? [];
    const fenced = claim.takeover === true ? await io.fenceStream(handle, record.fence) : undefined;
    const allocated = Math.max(record.nextLineSeq ?? 0, fenced ?? 0);
    const confirmedThrough = io.confirmedLines(handle, record.fence - 1) ?? 0;
    const start =
      fenced ?? Math.min(Math.max(pending[0]?.seq ?? allocated, confirmedThrough), allocated);
    const writer = io.createLineWriter(handle, record.fence, start, config.streamFlushMs);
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

    const observeMailbox = (latest: WorldSessionRecord) => {
      if (local.fence !== fence || local.slice === undefined) return;
      if (latest.cancelRequested === true) {
        local.cancelling = true;
        local.slice.abort();
      } else if (
        latest.pendingInputs.some(
          (input) => input.message !== undefined && !run.knownInputs.has(deliveryIdOf(input)),
        )
      ) {
        local.steering?.abort();
      }
    };

    const writeOwned = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      try {
        const written = await io.write(handle, run.cursor, next);
        run.cursor = written.cursor;
        return absorb(next, written.foreign);
      } catch (error) {
        if (!isSuperseded(error)) throw error;
        run.leaseLost.abort();
        run.writer?.stop();
        throw lostLease(run);
      }
    };

    const release = async (next: WorldSessionRecord): Promise<WorldSessionRecord> => {
      const late = absorb(next, local.inbox.splice(0));
      if (
        next.ownerId !== undefined ||
        isSessionEnded(next) ||
        (late.pendingInputs.length === 0 && late.cancelRequested !== true)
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
            if (run.record.ownerId !== ownerId || run.leaseLost.signal.aborted || run.cut) return;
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
      settle(exit: StepOutcome, final: boolean) {
        const { record } = run;
        const projection = storedProjection(record.state);
        const active = activeTurnIdOf(projection);
        const working = exit.kind === "continue" || record.pendingInputs.length > 0;
        for (const id of run.takenIds) {
          if (!local.waiters.has(id)) continue;
          const turnId = projection.view.deliveries[id]?.turnId ?? run.turnOf.get(id);
          const pending = record.pendingInputs.some((input) => deliveryIdOf(input) === id);
          const settled =
            turnId === undefined || turnId === active ? undefined : run.settledOf.get(turnId);
          if (!final && (pending || (settled === undefined && working))) continue;
          resolveTaken(id, report(record, pending, { ...settled, deliveryId: id, exit }));
        }
      },

      settleEnded(outcome: StepOutcome) {
        const exit: StepOutcome =
          outcome.kind === "ended" ? outcome : { kind: "ended", output: undefined };
        for (const pending of local.controls.splice(0)) {
          pending.resolve(report(run.record, false, { exit }));
        }
        for (const [id, waiters] of local.waiters) {
          const result = report(run.record, false, { deliveryId: id, exit });
          for (const waiter of waiters) waiter.resolve(result);
        }
        local.waiters.clear();
      },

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

      rejectFailed(error: unknown) {
        const control = run.activeControl;
        run.activeControl = undefined;
        control?.reject(error);
        for (const pending of local.controls.splice(0)) pending.reject(error);
        for (const [id, waiters] of local.waiters) {
          for (const waiter of waiters) {
            if (waiter.fence !== fence) continue;
            waiters.delete(waiter);
            if (run.takenIds.has(id) || run.takenIds.size === 0) waiter.reject(error);
            else waiter.resolve(report(run.record, true, { deliveryId: id }));
          }
          if (waiters.size === 0) local.waiters.delete(id);
        }
      },
    };
  }

  type Settlement = ReturnType<typeof waiterSettlement>;

  function wakeScheduler(run: DriveRun, lease: Lease, settlement: Settlement) {
    const { drive, handle, local, sessionId } = run;

    const scheduleAlarm = async (written: WorldSessionRecord) => {
      const at = written.wakeAt;
      if (at === undefined || at === run.scheduledWake || isSessionEnded(written)) return;
      run.scheduledWake = at;
      await enqueueQuietly(handle, wakeInput(sessionId, "alarm", at), {
        delaySeconds: delayUntil(at, now()),
        idempotencyKey: `wake:${handle.runId}:${at}`,
      });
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
      const abnormal = run.failed || run.leaseLost.signal.aborted;
      const owesWake =
        !run.handedOver &&
        !(run.failed && drive.inDelivery === true) &&
        !isSessionEnded(record) &&
        (abnormal ||
          (record.ownerId === undefined &&
            (record.pendingInputs.length > 0 ||
              record.hasRunnableWork === true ||
              record.cancelRequested === true)));
      if (owesWake) {
        await enqueueQuietly(handle, wakeInput(sessionId, "backstop"), {
          delaySeconds: abnormal ? Math.max(1, Math.ceil(leaseMs / 1000)) : 0,
        });
      }
      stopDriving(run);
      if (local.driving === 0) local.limits = undefined;
      if (local.driving === 0 && local.controls.length > 0) {
        redriveControls(sessionId, local);
      } else {
        forget(sessionId, local);
      }
    };

    return { abandon, finish, handOver, scheduleAlarm };
  }

  type Scheduler = ReturnType<typeof wakeScheduler>;

  function redriveControls(sessionId: string, local: LocalSession) {
    local.driving += 1;
    const finish = (settleControl: (control: ControlRequest) => void) => {
      local.cancelling = false;
      for (const pending of local.controls.splice(0)) settleControl(pending);
      local.driving -= 1;
      forget(sessionId, local);
    };
    void acquireForControl(sessionId).then(
      (next) => {
        if (next.acquired) {
          local.driving -= 1;
          return driveInRequest(sessionId, next, local, driveOptions(undefined, now())).catch(
            () => undefined,
          );
        }
        const res = reportUnacquired(next);
        finish((pending) => pending.resolve(res));
      },
      (err: unknown) => finish((pending) => pending.reject(err)),
    );
  }

  function sliceStream(run: DriveRun, lease: Lease, scheduler: Scheduler) {
    const { fence, handle, local, sessionId } = run;
    let opening: ReturnType<typeof setTimeout> | undefined;

    const openSoon = (open: (() => Promise<void>) | undefined) => {
      if (open === undefined || opening !== undefined) return;
      opening = setTimeout(() => {
        opening = undefined;
        if (run.buffered.at(-1)?.[3] !== true) return;
        open().catch((error: unknown) => {
          log.warn("an opening checkpoint failed; the drive stops at its next commit", {
            error,
            fence,
            sessionId,
          });
        });
      }, 0);
    };

    const closeOpening = () => {
      clearTimeout(opening);
      opening = undefined;
    };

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
          openSoon(runningStepCheckpoint());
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
      const beforeReactJson = JSON.stringify(snapshot.serializedContext);
      const afterReact = await snapshot.react(events.flat()).catch((error: unknown) => {
        log.warn("the harness event handlers failed", { error, sessionId });
        return undefined;
      });
      if (afterReact === undefined || JSON.stringify(afterReact) === beforeReactJson) return;
      const reacted = { ...run.record, serializedContext: afterReact, updatedAt: now() };
      await io.write(handle, run.cursor, reacted).then(
        (written) => {
          run.cursor = written.cursor;
          run.record = absorb(reacted, written.foreign);
        },
        (error: unknown) => {
          log.warn("dropped harness event handler state update after the in-band fence moved", {
            error,
            fence,
            sessionId,
          });
        },
      );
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
        const pendingInputs = ended
          ? []
          : run.taken === undefined
            ? latest.pendingInputs
            : latest.pendingInputs.slice(1);
        const id = deliveryIdOf(run.taken);
        const cancelRequested =
          !ended &&
          cancelled !== true &&
          latest.cancelRequested === true &&
          (runnable || activeTurnIdOf(projection) !== undefined)
            ? true
            : undefined;
        const leased =
          !ended &&
          (runnable ||
            cancelRequested === true ||
            pendingInputs.length > 0 ||
            local.controls.length > 0);
        if (!leased) await run.writer!.flush();
        const confirmed = run.writer!.confirmed();
        const stagedLines = [
          ...(latest.stagedLines?.filter(({ seq }) => seq >= confirmed && seq < first) ?? []),
          ...staged.filter(({ seq }) => seq >= confirmed),
        ];
        const next: WorldSessionRecord = {
          ...(latest.agentKey !== undefined && { agentKey: latest.agentKey }),
          cancelRequested,
          compaction: snapshot.session.compaction,
          consecutiveCutoffs: sliceEnd ? undefined : latest.consecutiveCutoffs,
          continuationToken: snapshot.session.continuationToken,
          deliveredIds:
            id === undefined
              ? latest.deliveredIds
              : [...(latest.deliveredIds ?? []), id].slice(-DELIVERED_ID_LIMIT),
          fence,
          hasRunnableWork: !ended && runnable ? true : undefined,
          historyChunkIds,
          historyTail: sealed < history.length ? history.slice(sealed) : undefined,
          leaseExpiresAt: leased ? ts + leaseMs : undefined,
          linesClosed: ended ? true : latest.linesClosed,
          nextLineSeq: run.nextSeq,
          ownerId: leased ? ownerId : undefined,
          pendingInputs,
          schemaVersion: latest.schemaVersion,
          serializedContext: snapshot.serializedContext,
          sessionId,
          stagedLines: stagedLines.length > 0 ? stagedLines : undefined,
          state: snapshot.session.state,
          turnSteps: ended ? undefined : turnSteps,
          updatedAt: ts,
          wakeAt: ended ? undefined : wakeAt,
        };
        const unchanged = staged.length === 0 && sameDurableState(latest, next);
        run.record = await lease.release(unchanged ? latest : await lease.writeOwned(next));
        lease.observeMailbox(run.record);
        run.taken = undefined;
        for (const { line, seq } of staged) run.writer!.put(seq, lineJson(line));
        if (run.record.ownerId !== ownerId) await scheduler.scheduleAlarm(run.record);
        if (ended) {
          await run.writer!.flush();
          await world.streams.close(handle.runId, handle.streamName);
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

    return { closeOpening, commit, onEvent };
  }

  type SliceStream = ReturnType<typeof sliceStream>;

  interface SlicePlan {
    readonly stop: CoreStop | undefined;
    readonly steps: number;
    readonly takenId: string | undefined;
    readonly turnId: string | undefined;
  }

  function planSlice(run: DriveRun, session: HarnessSession): SlicePlan {
    const { local } = run;
    run.record = absorb(run.record, local.inbox.splice(0));
    run.activeControl = local.controls.shift();
    const { record } = run;
    const turnId = activeTurnIdOf(storedProjection(session.state));
    const counted = record.turnSteps;
    const steps = counted !== undefined && counted.turnId === turnId ? counted.steps : 0;
    if (run.activeControl !== undefined && run.activeControl.control !== "compact") {
      local.cancelling = false;
    }
    const cutoffs = record.consecutiveCutoffs ?? 0;
    const stop: CoreStop | undefined =
      run.activeControl !== undefined
        ? undefined
        : local.cancelling || record.cancelRequested === true
          ? "cancel"
          : cutoffs >= MAX_CONSECUTIVE_CUTOFFS
            ? {
                code: "TURN_DEADLINE_EXCEEDED",
                message: `The turn was cut off at its maxDuration ${cutoffs} times in a row without finishing a step.`,
              }
            : turnId !== undefined && record.hasRunnableWork === true && steps >= maxStepsPerTurn
              ? {
                  code: "TURN_STEP_LIMIT",
                  message: `The turn ran ${steps} steps without settling.`,
                }
              : undefined;
    run.taken =
      run.activeControl === undefined && stop === undefined ? record.pendingInputs[0] : undefined;
    const takenId = deliveryIdOf(run.taken);
    if (takenId !== undefined) run.takenIds.add(takenId);
    run.knownInputs = new Set(record.pendingInputs.map(deliveryIdOf));
    return { steps, stop, takenId, turnId };
  }

  async function executeSlice(
    run: DriveRun,
    lease: Lease,
    stream: SliceStream,
    plan: SlicePlan,
    session: HarnessSession,
    serializedContext: WorldSessionRecord["serializedContext"],
  ): Promise<"cut" | SliceResult> {
    const { local } = run;
    local.slice = new AbortController();
    local.steering = new AbortController();
    const signals = [
      local.slice.signal,
      run.leaseLost.signal,
      run.drive.claimSignal,
      run.activeControl?.signal,
      ...[...local.waiters].flatMap(([id, waiters]) =>
        id === plan.takenId || (plan.turnId !== undefined && run.turnOf.get(id) === plan.turnId)
          ? [...waiters].map((waiter) => waiter.signal)
          : [],
      ),
    ].filter((signal) => signal !== undefined);
    let sliceOpen = true;
    const cutoff = lease.cutoff();
    const running = runCoreStep({
      abortSignal: AbortSignal.any(signals),
      agent: config.agent,
      capabilities: config.capabilities,
      checkpoint: async (snapshot) => {
        if (run.cut) throw lostLease(run);
        if (sliceOpen) await stream.commit(snapshot, true, undefined, run.record.turnSteps, false);
      },
      continuations: config.continuations,
      control: run.activeControl?.control,
      hostPorts: config.hostPorts,
      input: run.taken,
      maxSteps: maxStepsPerSlice,
      now,
      onEvent: stream.onEvent(() => sliceOpen),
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
    const raced = await Promise.race([running, cutoff.reached]);
    cutoff.dispose();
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
    plan: SlicePlan,
    slice: SliceResult,
  ) {
    const { local } = run;
    if (plan.stop === "cancel" || slice.cancelled === true) local.cancelling = false;
    const after = storedProjection(slice.session.state);
    const afterTurnId = activeTurnIdOf(after);
    const latestTurnId = after.view.session.latestTurnId;
    const { takenId, turnId } = plan;
    const takenTurnId =
      takenId === undefined
        ? undefined
        : (after.view.deliveries[takenId]?.turnId ?? afterTurnId ?? latestTurnId);
    if (takenTurnId !== undefined) run.turnOf.set(takenId!, takenTurnId);
    await stream.commit(
      slice,
      slice.outcome.kind === "continue",
      slice.outcome.kind === "waiting" ? slice.outcome.wakeAt : undefined,
      afterTurnId === undefined
        ? undefined
        : {
            steps: (afterTurnId === turnId ? plan.steps : 0) + slice.stepsRun,
            turnId: afterTurnId,
          },
      true,
      slice.cancelled,
    );
    const completedControl = run.activeControl;
    run.activeControl = undefined;
    completedControl?.resolve(report(run.record, false, { exit: slice.outcome }));
    const turn = slice.outcome.kind === "settled" ? slice.outcome.turn : undefined;
    if (
      latestTurnId !== undefined &&
      latestTurnId !== afterTurnId &&
      !run.settledOf.has(latestTurnId)
    ) {
      run.settledOf.set(latestTurnId, { cancelled: slice.cancelled, settledTurn: turn });
    }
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
    local.limits = { cutoffAt: drive.cutoffAt, deadlineAt: drive.deadlineAt };
    const run: DriveRun = {
      buffered: [],
      committing: Promise.resolve(),
      cursor: claim.cursor!,
      cut: false,
      drive,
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
      const missing = missingDriver(session.state);
      if (missing !== undefined) {
        throw new Error(
          `Session "${sessionId}" has a pending durable call "${missing.callId}" of kind "${missing.kind}", but this runtime registers no continuation driver for it. Wake the session from a runtime that registers that driver.`,
        );
      }
      let { serializedContext } = run.record;
      let settledTurn: SettledTurn | undefined;

      while (true) {
        const plan = planSlice(run, session);
        const slice = await executeSlice(run, lease, stream, plan, session, serializedContext);
        if (slice === "cut") return await scheduler.handOver({ kind: "continue" }, "cutoff");
        const { ended, turn } = await commitSlice(run, stream, plan, slice);
        session = slice.session;
        serializedContext = run.record.serializedContext;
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
        if (released && (ended || local.inbox.length === 0)) {
          stopDriving(run);
          return report(run.record, false, {
            cancelled: slice.cancelled,
            exit: slice.outcome,
            settledTurn,
          });
        }
        if (drive.deadlineAt !== undefined && now() >= drive.deadlineAt) {
          return await scheduler.handOver(slice.outcome, "deadline");
        }
      }
    } catch (error) {
      await scheduler.abandon(error);
      throw error;
    } finally {
      lease.stop();
      releaseChannel?.();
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

  async function driveInRequest(
    sessionId: string,
    claim: Claim,
    local: LocalSession,
    drive: Drive,
  ): Promise<WorldDeliverResult> {
    const handle = claim.handle!;
    if (world.capabilities?.experimental_queueHold === true) {
      const sent = await enqueueQuietly(handle, wakeInput(sessionId, "drive"), {
        experimental_hold: true,
        idempotencyKey: `drive:${handle.runId}:${claim.record.fence}`,
      });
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

  function runControl(
    sessionId: string,
    control: CoreControl,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<WorldDeliverResult> {
    return claimed(sessionId, async (local) => {
      const enqueue = (): Promise<WorldDeliverResult> =>
        new Promise<WorldDeliverResult>((resolve, reject) => {
          local.controls.push({ control, reject, resolve, signal: options?.abortSignal });
        });
      if (local.driving > 0) {
        const pending = enqueue();
        if (control !== "compact") {
          local.cancelling = true;
          local.slice?.abort();
        }
        return await pending;
      }
      const claim = await acquireForControl(sessionId);
      if (!claim.acquired) return reportUnacquired(claim);
      const pending = enqueue();
      driveInRequest(sessionId, claim, local, driveOptions(undefined, now())).catch(
        () => undefined,
      );
      return await pending;
    });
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
    if (startIndex < 0) {
      const total = (await io.load(handle)).record?.nextLineSeq ?? 0;
      startIndex = Math.max(0, total + startIndex);
    }
    const filter = createLineFilter(sessionId);
    for await (const entry of io.readStream(handle, { follow, signal })) {
      if (!filter.accept(entry) || entry.kind !== "line" || entry.seq < startIndex) continue;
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
      });
      if (result.handover === true) return { timeoutSeconds: 0 };
      return result.wakeAt !== undefined && result.status === "parked"
        ? { timeoutSeconds: delayUntil(result.wakeAt, now()) }
        : undefined;
    });
  }

  let httpHandler: ((request: Request) => Promise<Response>) | undefined;
  function deliverAttached(
    sessionId: string,
    input: HarnessStepInput,
    options: WorldDriveOptions | undefined,
    accept: (accepted: WorldDeliverResult) => void = () => options?.onAccepted?.(),
  ): Promise<WorldDeliverResult> {
    return claimed(sessionId, async (local) => {
      const startedAt = now();
      const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
      const addressed: HarnessStepInput =
        deliveryIdOf(input) === undefined
          ? { ...input, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }
          : input;
      let waiter!: Waiter;
      const outcome = new Promise<WorldDeliverResult>((resolve, reject) => {
        waiter = { reject, resolve, signal: options?.abortSignal };
      });
      outcome.catch(() => undefined);
      const waiters = local.waiters.get(deliveryId) ?? new Set();
      local.waiters.set(deliveryId, waiters.add(waiter));
      const leave = () => {
        waiters.delete(waiter);
        if (waiters.size === 0 && local.waiters.get(deliveryId) === waiters)
          local.waiters.delete(deliveryId);
      };
      const joinLocal = () => {
        waiter.fence = local.fence;
        local.inbox.push({ input: addressed, kind: "input" });
        if (addressed.message !== undefined) local.steering?.abort();
      };
      let posted = false;
      try {
        if (local.driving > 0 || !runInRequest) {
          const handle = (await io.open(sessionId, true))!;
          await io.post(handle, { input: addressed, kind: "input" }, deliveryId);
          posted = true;
          if (!runInRequest && local.driving === 0) {
            await io.enqueue(handle, wakeInput(sessionId, "drive"), {});
            leave();
            const queued = await readRecord(sessionId);
            const result = report(queued ?? initialRecord(sessionId, startedAt), true, {
              deliveryId,
            });
            accept(result);
            return result;
          }
        }
      } catch (error) {
        leave();
        throw error;
      }
      if (posted && local.driving > 0) {
        joinLocal();
        accept({
          deliveryId,
          fence: local.fence ?? 0,
          openInteractionIds: [],
          queuedOnly: false,
          sessionId,
          status: "running",
        });
      } else {
        const claim = await acquireOrEnqueue(sessionId, addressed, undefined, posted).catch(
          (error: unknown) => {
            leave();
            throw error;
          },
        );
        if (claim === undefined) {
          leave();
          throw new Error(`WorldActor could not open session "${sessionId}".`);
        }
        accept(report(claim.record, !claim.acquired, { deliveryId }));
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          driveInRequest(sessionId, claim, local, driveOptions(options, startedAt)).catch(
            (error: unknown) => {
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
      return await outcome.catch((error: unknown) => {
        if (error instanceof Error && !("deliveryId" in error)) {
          Object.assign(error, { deliveryId });
        }
        throw error;
      });
    });
  }

  function deliverDetached(
    sessionId: string,
    input: HarnessStepInput,
    options: WorldDriveOptions,
  ): Promise<WorldDeliverResult> {
    const { abortSignal, detached: _detached, onAccepted, ...limits } = options;
    const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
    const addressed: HarnessStepInput =
      deliveryIdOf(input) === undefined
        ? { ...input, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }
        : input;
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
      const turn = deliverAttached(sessionId, addressed, limits, (accepted) => {
        onAccepted?.();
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
    cancel: (sessionId) =>
      claimed(sessionId, async (local) => {
        if (local.driving > 0) {
          local.cancelling = true;
          local.slice?.abort();
          return undefined;
        }
        const claim = await acquireOrEnqueue(sessionId, undefined, true);
        if (claim === undefined) return undefined;
        if (!claim.acquired) return report(claim.record, false);
        local.cancelling = true;
        return await driveInRequest(sessionId, claim, local, driveOptions(undefined, now()));
      }),

    clear: (sessionId) => runControl(sessionId, "clear"),

    compact: (sessionId, options) => runControl(sessionId, "compact", options),

    createHttpQueueHandler: (handler = self.createQueueHandler()) =>
      httpQueueHandler(world, queuePrefixOf(io.topic), handler),

    createQueueHandler: () => (message, meta) => self.handleQueueMessage(message, meta),

    driveLimits: (sessionId) => locals.get(sessionId)?.limits,

    deliver: (sessionId, input, options) =>
      options?.detached === true
        ? deliverDetached(sessionId, input, options)
        : deliverAttached(sessionId, input, options),

    end: (sessionId, reason) => runControl(sessionId, { kind: "end", reason }),

    getRecord: readRecord,

    async handleQueue(request) {
      httpHandler ??= self.createHttpQueueHandler();
      return httpHandler(request);
    },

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

    queueTopic: io.topic,

    registerQueueHandler: (handler = self.createQueueHandler()) =>
      registerWorldQueueHandler(world, queuePrefixOf(io.topic), handler),

    runIdOf: async (sessionId) => (await io.open(sessionId, false))?.runId,

    scanDueAlarms: (at = now()) => scanWorldAlarms(world, io, at),

    stream,

    world,

    wake: (sessionId, options) =>
      claimed(sessionId, async (local) => {
        const startedAt = now();
        const claim = await acquireOrEnqueue(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveInRequest(sessionId, claim, local, driveOptions(options, startedAt));
      }),
  };
  return self;
}
