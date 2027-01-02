import type { ModelMessage } from "ai";

import type { AgentIdentity } from "#context/keys.js";
import type { SessionCapabilities } from "#shared/session-types.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import type { HostPorts } from "#context/core-host.js";
import type { HitlExecutionHandlers } from "#execution/core/hitl-handlers.js";
import { createActorSliceDriver, type ActorSliceCommit } from "#hosts/fenced/actor-slice-driver.js";
import { createActorPublisher } from "#hosts/fenced/actor-publisher.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SessionPublication,
  SettledTurn,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { fitLineBytes } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionUsageLimitSetting } from "#shared/agent-definition.js";
import { bytesToBase64 } from "#shared/bytes.js";
import {
  activeChannelKeyOf,
  dispatchChannelProgress,
  requireChannelHost,
  type ActorChannelHost,
  type ChannelBatchItem,
} from "./actor-channel.js";
import {
  addressDeliveryInput,
  assertContinuationDrivers,
  attachDeliveryIdOnError,
  buildActorReport,
  projectActorCheckpoint,
  shouldRetainActorLease,
  withoutTakenDelivery,
  createActorControls,
  createLocalSessionRegistry,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_STEPS_PER_TURN,
  isSessionEnded,
  NO_CANCEL,
  observeMailboxForSlice,
  planActorSlice,
  registerDeliveryWaiter,
  rejectFailedWaiters,
  settleActiveWaiters,
  settleEndedWaiters,
  type ActorDriveState,
  type ActorOutcome,
  type BaseLocalSession,
} from "./actor-shared.js";
import {
  createActorLineStore,
  drainPendingLines,
  storedLineCount,
  streamStoredLines,
  type StagedLineProgress,
  type ActorLineStore,
} from "./session-lines.js";
import {
  alarmWakeAtOf,
  assertChannelBindingMatch,
  canAdmitDuringActiveTurn,
  casSessionRecord,
  chunksOutside,
  createInitialSessionRecord,
  deleteHistoryChunks,
  deliveryDedupeKeysOf,
  deliveryIdOf,
  hasTurnPayload,
  hasUndispatchedChannelLines,
  hydrateHarnessSession,
  isSessionLeaseActive,
  activeTurnOf,
  mergeCancelRequested,
  parseSessionRecord,
  saveHistoryChunks,
  scanAlarmIndex,
  type ChannelDeliveryMeta,
  type KnownSessionRecord,
  type PendingDelivery,
  type SessionActorStatus,
  type SessionRecord,
  sessionStorageKey,
  syncAlarmIndex,
} from "./session-record.js";
import type { SessionStorage } from "./storage.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import { projectActiveTurnFromRecord } from "./active-turn.js";

const log = /*#__PURE__*/ createLogger("execution.fenced-actor");

export interface FencedActorConfig {
  readonly storage: SessionStorage;
  readonly harness: HarnessStack;
  readonly hitl?: HitlExecutionHandlers;
  readonly actorName?: string;
  readonly agentIdentity?: AgentIdentity;
  readonly cacheScope?: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimitSetting;
  readonly continuations?: readonly ContinuationDriver[];
  readonly externalUsage?: KernelConfig["externalUsage"];
  readonly hostPorts?: HostPorts;
  readonly capabilities?: SessionCapabilities;
  readonly leaseMs?: number;
  readonly maxDurationMs?: number;
  readonly handoverReserveMs?: number;
  readonly shutdownSignal?: AbortSignal;
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  readonly maxStepsPerSlice?: number;
  readonly maxStepsPerTurn?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly isOwnerAlive?: (ownerId: string) => Promise<boolean> | boolean;
  readonly rootSessionIdOf?: (sessionId: string) => string | undefined;
  readonly channelHost?: ActorChannelHost;
  readonly lines?: Pick<ActorLineStore, "drain" | "emitProgress" | "hasLiveReaders">;
  readonly onEvent?: (
    sessionId: string,
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
    context?: { readonly beforeView: SessionView },
  ) => Promise<void> | void;
  readonly importPendingHistory?: (
    state: HarnessSession["state"],
    input: HarnessStepInput,
  ) => HarnessStepInput;
  readonly onSessionEnded?: (sessionId: string) => Promise<void> | void;
}

export interface ActorDeliverResult {
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly fence: number;
  readonly status: SessionActorStatus;
  readonly queuedOnly: boolean;
  readonly duplicate?: true;
  readonly cancelled?: true;
  readonly handover?: true;
  readonly exit?: StepOutcome;
  readonly settledTurn?: SettledTurn;
  readonly wakeAt?: number;
  readonly openInteractionIds: readonly string[];
}

export interface ActorAccepted {
  readonly duplicate?: boolean;
  readonly duplicateWithDifferentId?: true;
  readonly nextLineSeq?: number;
  readonly sessionNotActive?: true;
}

export interface ActorDeliverOptions {
  readonly abortSignal?: AbortSignal;
  readonly channelMeta?: ChannelDeliveryMeta;
  readonly detached?: boolean;
  readonly idempotencyKey?: string;
  readonly knownNew?: boolean;
  readonly onAccepted?: (accepted: ActorAccepted) => void;
  readonly requireExisting?: boolean;
  readonly userStatePatch?: import("#shared/json.js").JsonObject;
}

export interface ActorInterruptOptions {
  readonly deliveryId?: string;
  readonly turnId?: string | null;
  readonly onMatch?: () => void;
}

export interface FencedActorRuntime {
  deliver(
    sessionId: string,
    input: HarnessStepInput,
    options?: ActorDeliverOptions,
  ): Promise<ActorDeliverResult>;
  wake(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult | undefined>;
  cancel(
    sessionId: string,
    options?: ActorInterruptOptions,
  ): Promise<ActorDeliverResult | undefined>;
  interrupt?(
    sessionId: string,
    options?: ActorInterruptOptions,
  ): Promise<ActorDeliverResult | undefined>;
  clear(sessionId: string, deliveryId?: string): Promise<ActorDeliverResult>;
  compact(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal; readonly deliveryId?: string },
  ): Promise<ActorDeliverResult>;
  end(sessionId: string, reason?: string, deliveryId?: string): Promise<ActorDeliverResult>;
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  getRecord(sessionId: string): Promise<SessionRecord | undefined>;
  getTurnState(sessionId: string): Promise<ActiveTurnSnapshot>;
}

type LocalSession = BaseLocalSession<ActorDeliverResult>;

interface Claim {
  readonly acquired: boolean;
  readonly duplicate?: true;
  readonly ended?: true;
  readonly notActive?: true;
  readonly record: SessionRecord;
  readonly version?: string;
}

export function createFencedActorRuntime(config: FencedActorConfig): FencedActorRuntime {
  const {
    actorName,
    channelHost,
    handoverReserveMs = 5_000,
    isOwnerAlive,
    leaseMs = DEFAULT_LEASE_MS,
    lines,
    maxDurationMs,
    maxStepsPerTurn = DEFAULT_MAX_STEPS_PER_TURN,
    now = () => Date.now(),
    onEvent,
    onHandover,
    rootSessionIdOf,
    shutdownSignal,
    storage,
  } = config;
  const continuations = config.continuations ?? [createResumableToolDriver({ now })];
  const effectiveConfig =
    continuations === config.continuations ? config : { ...config, continuations };
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const syncAlarm = async (record: SessionRecord) => {
    const ended = isSessionEnded(record);
    const nextWake = alarmWakeAtOf(record, ended);
    const nextOwner =
      !ended && record.ownerId !== undefined && record.leaseExpiresAt !== undefined
        ? record.ownerId
        : undefined;
    await syncAlarmIndex(
      storage,
      record.sessionId,
      record.fence,
      nextWake,
      undefined,
      nextOwner,
    ).catch((error: unknown) => {
      log.warn("failed to update alarm index", { error, sessionId: record.sessionId });
    });
  };
  const { claimed, forget } = createLocalSessionRegistry<LocalSession>(() => ({
    cancelling: NO_CANCEL,
    claims: 0,
    controls: [],
    driving: 0,
    waiters: new Map(),
  }));
  const interruptWaiters = new Map<string, Set<(result: ActorDeliverResult | undefined) => void>>();
  const resolveInterruptWaiters = (sessionId: string, result: ActorDeliverResult | undefined) => {
    const waiters = interruptWaiters.get(sessionId);
    if (waiters === undefined) return;
    interruptWaiters.delete(sessionId);
    for (const finish of waiters) finish(result);
  };

  const assertOwnedActor = (sessionId: string, existing: SessionRecord | undefined) => {
    if (
      existing?.actorName !== undefined &&
      actorName !== undefined &&
      existing.actorName !== actorName
    ) {
      throw new Error(
        `Session "${sessionId}" belongs to actor "${existing.actorName}", not "${actorName}".`,
      );
    }
  };

  const initialRecord = (sessionId: string, ts: number) =>
    createInitialSessionRecord(sessionId, ts, {
      actorName,
      rootSessionId: rootSessionIdOf?.(sessionId),
    });

  const casWith = <T>(
    sessionId: string,
    plan: (
      current: SessionRecord | undefined,
    ) =>
      | { readonly kind: "done"; readonly result: T }
      | { readonly kind: "write"; readonly record: SessionRecord; readonly result: T },
    knownRef?: { current?: KnownSessionRecord },
  ): Promise<T> =>
    casSessionRecord(storage, sessionId, plan, {
      known: knownRef?.current,
      onWritten(written) {
        if (knownRef !== undefined) knownRef.current = written;
      },
    }).catch((error: unknown) => {
      if (knownRef !== undefined) knownRef.current = undefined;
      throw error;
    });

  async function acquire(
    sessionId: string,
    opts: {
      readonly input?: PendingDelivery;
      readonly cancel?: true | string;
      readonly create?: true;
      readonly requireExisting?: boolean;
    } = {},
  ): Promise<Claim | undefined> {
    let intentFence: number | undefined;
    const existingEntry = await storage.get(sessionStorageKey(sessionId));
    const existingRecord =
      existingEntry === undefined ? undefined : parseSessionRecord(existingEntry.value);
    const inactiveExisting =
      opts.requireExisting === true &&
      (existingRecord === undefined ||
        isSessionEnded(existingRecord) ||
        existingRecord.channel?.retired === true);
    let deadLease: { readonly fence: number; readonly ownerId: string } | undefined;
    if (
      !inactiveExisting &&
      existingRecord !== undefined &&
      (!isSessionEnded(existingRecord) || hasUndispatchedChannelLines(existingRecord)) &&
      existingRecord.ownerId !== undefined &&
      existingRecord.ownerId !== ownerId &&
      isSessionLeaseActive(existingRecord, now()) &&
      isOwnerAlive !== undefined
    ) {
      const alive = await Promise.resolve(isOwnerAlive(existingRecord.ownerId)).catch(() => true);
      if (!alive) {
        deadLease = { fence: existingRecord.fence, ownerId: existingRecord.ownerId };
      }
    }
    if (
      !inactiveExisting &&
      ((existingRecord !== undefined &&
        (!isSessionEnded(existingRecord) || hasUndispatchedChannelLines(existingRecord))) ||
        opts.input !== undefined ||
        opts.create === true)
    ) {
      intentFence = (existingRecord?.fence ?? 0) + 1;
      if (!(await syncAlarmIndex(storage, sessionId, intentFence, 0, now()))) {
        throw new Error(`Failed to persist the recovery alarm for session "${sessionId}".`);
      }
    }
    let version: string | undefined;
    const claim = await casSessionRecord<Claim | undefined>(
      storage,
      sessionId,
      (existing) => {
        if (existing === undefined) {
          if (opts.requireExisting === true) {
            return {
              kind: "done",
              result: {
                acquired: false,
                ended: true,
                notActive: true,
                record: initialRecord(sessionId, now()),
              },
            };
          }
          if (opts.input === undefined && opts.create !== true) {
            return { kind: "done", result: undefined };
          }
        }
        assertOwnedActor(sessionId, existing);
        assertChannelBindingMatch(existing, opts.input?.channelMeta);
        if (
          existing !== undefined &&
          (isSessionEnded(existing) ||
            (opts.requireExisting === true && existing.channel?.retired === true)) &&
          !(
            opts.input === undefined &&
            opts.cancel === undefined &&
            hasUndispatchedChannelLines(existing)
          )
        ) {
          return {
            kind: "done",
            result: {
              acquired: false,
              ended: true,
              ...(opts.requireExisting === true && { notActive: true as const }),
              record: existing,
            },
          };
        }
        const ts = now();
        const current = existing ?? {
          ...initialRecord(sessionId, ts),
          ...(lines !== undefined && { nextLineSeq: 0 }),
        };
        const dedupeKeys = deliveryDedupeKeysOf(opts.input);
        const active =
          isSessionLeaseActive(current, ts) &&
          !(
            deadLease !== undefined &&
            current.ownerId === deadLease.ownerId &&
            current.fence === deadLease.fence
          );
        const queued =
          dedupeKeys.length > 0 &&
          current.pendingInputs.some((pending) =>
            deliveryDedupeKeysOf(pending).some((key) => dedupeKeys.includes(key)),
          );
        if (
          (dedupeKeys.length > 0 &&
            dedupeKeys.some((key) => current.deliveredIds?.includes(key) === true)) ||
          (queued && active)
        ) {
          return { kind: "done", result: { acquired: false, duplicate: true, record: current } };
        }
        const pendingInputs =
          opts.input === undefined || queued
            ? current.pendingInputs
            : [...current.pendingInputs, opts.input];
        const cancel = opts.cancel;
        const recordTurnId = cancel === undefined ? undefined : activeTurnOf(current.state);
        const staleCancel = typeof cancel === "string" && recordTurnId !== cancel;
        if (staleCancel && (!active || recordTurnId !== undefined))
          return { kind: "done", result: { acquired: false, record: current } };
        if (active) {
          const nextCancel = mergeCancelRequested(current.cancelRequested, cancel, recordTurnId);
          if (opts.input === undefined && nextCancel === current.cancelRequested) {
            return { kind: "done", result: { acquired: false, record: current } };
          }
          const record: SessionRecord = {
            ...current,
            cancelRequested: nextCancel,
            pendingInputs,
            updatedAt: ts,
          };
          return { kind: "write", record, result: { acquired: false, record } };
        }
        const record: SessionRecord = {
          ...current,
          fence: current.fence + 1,
          leaseExpiresAt: ts + leaseMs,
          ownerId,
          pendingInputs,
          updatedAt: ts,
        };
        return { kind: "write", record, result: { acquired: true, record } };
      },
      {
        known:
          existingRecord === undefined
            ? null
            : { record: existingRecord, version: existingEntry!.version },
        onWritten: (written) => {
          version = written.version;
        },
      },
    );
    if (claim !== undefined && (!claim.acquired || claim.record.fence !== intentFence)) {
      await syncAlarm(claim.record);
    }
    if (intentFence !== undefined && claim !== undefined && claim.record.fence > intentFence) {
      await syncAlarmIndex(storage, sessionId, intentFence, undefined).catch(() => undefined);
    }
    return claim === undefined ? undefined : { ...claim, version };
  }

  const ownedBy = (latest: SessionRecord | undefined, fence: number): latest is SessionRecord =>
    latest !== undefined && latest.fence === fence && latest.ownerId === ownerId;

  function startHeartbeat(
    sessionId: string,
    fence: number,
    lost: AbortController,
    local: LocalSession,
    observeMailbox: (latest: SessionRecord) => void,
    knownRef: { current?: KnownSessionRecord },
  ): () => Promise<void> {
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(
      () => {
        renewing = renewing
          .then(async () => {
            const slice = local.slice;
            const record = await casWith<SessionRecord | undefined>(
              sessionId,
              (latest) => {
                if (!ownedBy(latest, fence)) return { kind: "done", result: undefined };
                const record = { ...latest, leaseExpiresAt: now() + leaseMs };
                return { kind: "write", record, result: record };
              },
              knownRef,
            );
            if (record === undefined) lost.abort();
            else if (local.fence === fence && slice !== undefined && local.slice === slice) {
              observeMailbox(record);
            }
          })
          .catch((error: unknown) => {
            log.warn("a lease heartbeat failed", { error, fence, sessionId });
          });
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    );
    timer.unref?.();
    return async () => {
      clearInterval(timer);
      await renewing;
    };
  }

  const report = (
    record: SessionRecord,
    queuedOnly: boolean,
    outcome?: ActorOutcome,
  ): ActorDeliverResult => buildActorReport(record, queuedOnly, now(), outcome);

  const controls = createActorControls(
    claimed,
    (sessionId, local) => {
      if (local.driving === 0) resolveInterruptWaiters(sessionId, undefined);
      forget(sessionId, local);
    },
    now,
    async (id) => (await acquire(id, { create: true }))!,
    (id, turnId) => acquire(id, { cancel: turnId ?? true }),
    (id, claim, local) => driveClaimed(id, claim, local),
    (id) => acquire(id),
  );

  async function driveClaimed(
    sessionId: string,
    claimInfo: Claim,
    local: LocalSession,
    claimSignal?: AbortSignal,
    priority: "foreground" | "background" = "foreground",
  ): Promise<ActorDeliverResult> {
    const claim = claimInfo.record;
    const { fence } = claim;
    local.driving += 1;
    local.fence = fence;
    local.activeTurnId = activeTurnOf(claim.state);
    let driving = true;
    const leaseLost = new AbortController();
    const lostLease = () =>
      new Error(`Lost fenced actor lease for session "${sessionId}" at fence ${fence}.`);
    const drive: ActorDriveState = {
      fence,
      knownInputs: new Set(),
      local,
      record: claim,
      settledOf: new Map(),
      takenIds: new Set(),
      turnOf: new Map(),
    };
    const knownRef: { current?: KnownSessionRecord } = {
      current:
        claimInfo.version === undefined ? undefined : { record: claim, version: claimInfo.version },
    };
    const casLease = <T>(
      plan: (
        current: SessionRecord | undefined,
      ) =>
        | { readonly kind: "done"; readonly result: T }
        | { readonly kind: "write"; readonly record: SessionRecord; readonly result: T },
    ) => casWith(sessionId, plan, knownRef);
    let drainedLineSeq = 0;
    const undrainedOf = (lines: SessionRecord["pendingLines"]) => {
      const rest = lines?.filter(({ seq }) => seq >= drainedLineSeq);
      return rest?.length ? rest : undefined;
    };
    let sliceStartChunks: readonly string[] = drive.record.historyChunkIds;
    const observeMailbox = (latest: SessionRecord) => observeMailboxForSlice(drive, latest);
    const stopHeartbeat = startHeartbeat(
      sessionId,
      fence,
      leaseLost,
      local,
      observeMailbox,
      knownRef,
    );
    const drain = async (afterCommit = false, progress?: readonly StagedLineProgress[]) => {
      const committed = drive.record;
      if (committed.nextLineSeq === undefined) return;
      try {
        if (lines !== undefined) await lines.drain(committed, progress);
        else await drainPendingLines(storage, sessionId, committed);
      } catch (error) {
        if (!afterCommit) throw error;
        log.warn("failed to drain committed session lines; a later drain or reader recovers them", {
          error,
          fence,
          sessionId,
        });
        return;
      }
      drainedLineSeq = committed.nextLineSeq;
      if (afterCommit && committed.pendingLines?.length && committed.ownerId !== ownerId) {
        await casLease((latest) =>
          latest?.fence === fence &&
          latest.ownerId === committed.ownerId &&
          latest.nextLineSeq === drainedLineSeq &&
          latest.pendingLines?.length
            ? { kind: "write", record: { ...latest, pendingLines: undefined }, result: undefined }
            : { kind: "done", result: undefined },
        ).catch(() => undefined);
      }
    };
    let written: string[] | undefined;
    let committing: Promise<void> = Promise.resolve();
    const publisher = createActorPublisher({
      sessionId,
      now,
      onEvent,
      log,
      progress:
        lines !== undefined || channelHost?.dispatchProgress !== undefined
          ? {
              kind: "ephemeral",
              hasLiveListeners: () =>
                channelHost?.dispatchProgress !== undefined ||
                lines?.hasLiveReaders?.(sessionId) === true,
              emit: (event) => {
                lines?.emitProgress(sessionId, [event]);
                return dispatchChannelProgress(channelHost, log, {
                  drive,
                  event,
                  record: drive.record,
                  sessionId,
                });
              },
            }
          : undefined,
    });

    const commitChannel = async (
      channel: NonNullable<SessionRecord["channel"]>,
      keep: (latest: SessionRecord) => boolean,
    ) => {
      drive.record = await casLease((latest) => {
        if (!ownedBy(latest, fence)) throw lostLease();
        const ts = now();
        const leased = keep(latest);
        const next: SessionRecord = {
          ...latest,
          channel,
          leaseExpiresAt: leased ? ts + leaseMs : undefined,
          ownerId: leased ? ownerId : undefined,
          pendingLines: undrainedOf(latest.pendingLines),
          updatedAt: ts,
        };
        return { kind: "write", record: next, result: next };
      });
      observeMailbox(drive.record);
    };

    const commit = (entry: ActorSliceCommit): Promise<void> => {
      const { snapshot, sliceEnd } = entry;
      const flushed = publisher.take();
      committing = committing.then(async () => {
        written = [];
        const previous = drive.record;
        const facts = flushed.flatMap((item) => (item.progress ? [] : item.publication));
        const activeChannelKey = activeChannelKeyOf(previous, drive.taken?.channelMeta?.channelKey);
        const hasChannelWork = activeChannelKey !== undefined;
        if (hasChannelWork) requireChannelHost(channelHost, sessionId);
        const baseLineSeq =
          (lines !== undefined || hasChannelWork) && previous.nextLineSeq === undefined
            ? await storedLineCount(storage, sessionId)
            : 0;
        const historyChunkIds = await saveHistoryChunks(
          storage,
          sessionId,
          snapshot.session.history,
          previous.historyChunkIds,
          written,
        );
        let stagedProgress: StagedLineProgress[] = [];
        let channelItems: ChannelBatchItem[] = [];
        let throughSeq = -1;
        drive.record = await casLease((latest) => {
          if (!ownedBy(latest, fence)) throw lostLease();
          const ts = now();
          let nextLineSeq = latest.nextLineSeq;
          let pendingLines = undrainedOf(latest.pendingLines);
          stagedProgress = [];
          channelItems = [];
          let firstSeq: number | undefined;
          if (lines !== undefined || nextLineSeq !== undefined || hasChannelWork) {
            const first = nextLineSeq ?? baseLineSeq;
            firstSeq = first;
            const at = new Date(ts).toISOString();
            const staged: { readonly seq: number; readonly encoded: string }[] = [];
            for (const item of flushed) {
              if (item.progress) {
                const after = first + staged.length;
                stagedProgress.push({ after, events: [item.publication] });
                if (hasChannelWork) {
                  channelItems.push({
                    event: item.publication,
                    kind: "progress",
                    nextLineSeq: after,
                  });
                }
                continue;
              }
              for (const raw of linesOf(item.publication, at)) {
                const fitted = fitLineBytes(raw);
                if (fitted === undefined) continue;
                const seq = first + staged.length;
                if (hasChannelWork) channelItems.push({ kind: "line", line: fitted.line, seq });
                staged.push({
                  encoded: bytesToBase64(fitted.bytes),
                  seq,
                });
              }
            }
            nextLineSeq = first + staged.length;
            throughSeq = nextLineSeq - 1;
            if (staged.length > 0) pendingLines = [...(pendingLines ?? []), ...staged];
          }
          const checkpoint = projectActorCheckpoint(latest, {
            ...entry,
            facts,
            firstSeq,
            hasControls: local.controls.length > 0,
            historyChunkIds,
            holdLeaseForChannel: hasChannelWork && (channelItems.length > 0 || sliceEnd),
            leaseMs,
            now: ts,
            ownerId,
            taken: drive.taken,
          });
          const next: SessionRecord = {
            ...checkpoint,
            actorName: latest.actorName,
            nextLineSeq,
            pendingLines: pendingLines?.length ? pendingLines : undefined,
            retiredChunkIds: chunksOutside(
              [
                ...(sliceEnd ? sliceStartChunks : (latest.retiredChunkIds ?? [])),
                ...latest.historyChunkIds,
              ],
              historyChunkIds,
            ),
          };
          return { kind: "write", record: next, result: next };
        });
        observeMailbox(drive.record);
        drive.taken = written = undefined;
        const deleting = deleteHistoryChunks(
          storage,
          chunksOutside(
            previous.retiredChunkIds,
            drive.record.historyChunkIds,
            drive.record.retiredChunkIds,
          ),
        ).catch(() => undefined);
        await drain(true, stagedProgress.length > 0 ? stagedProgress : undefined).finally(
          () => deleting,
        );
        if (
          drive.record.channel !== undefined &&
          drive.record.channel.retired !== true &&
          (channelItems.length > 0 || sliceEnd)
        ) {
          const updatedChannel = await channelHost!.dispatchCommitted({
            beforeView: storedProjection(previous.state).view,
            binding: drive.record.channel,
            drive,
            ended: isSessionEnded(drive.record),
            items: channelItems,
            sessionId,
            sliceEnd,
            throughSeq,
          });
          await commitChannel(
            updatedChannel,
            (latest) =>
              !sliceEnd ||
              shouldRetainActorLease(latest, {
                forceRelease: entry.forceRelease,
                hasControls: local.controls.length > 0,
              }),
          );
        }
        if (
          drive.record.ownerId === ownerId &&
          !isSessionLeaseActive(drive.record, now()) &&
          !(await casLease((latest) =>
            ownedBy(latest, fence)
              ? {
                  kind: "write",
                  record: {
                    ...latest,
                    leaseExpiresAt: now() + leaseMs,
                    pendingLines: undrainedOf(latest.pendingLines),
                  },
                  result: true,
                }
              : { kind: "done", result: false },
          ))
        ) {
          throw lostLease();
        }
        await publisher.committed(flushed, previous, snapshot);
        if (sliceEnd && drive.record.ownerId !== ownerId) await syncAlarm(drive.record);
      });
      return committing;
    };

    const driver = createActorSliceDriver(
      effectiveConfig,
      drive,
      { publisher, commit },
      leaseLost.signal,
      claimSignal,
      priority,
    );
    const driveStartedAt = now();
    const handoverDeadline =
      maxDurationMs !== undefined
        ? driveStartedAt + Math.max(0, maxDurationMs - handoverReserveMs)
        : undefined;
    const shouldHandover = () =>
      shutdownSignal?.aborted === true ||
      (handoverDeadline !== undefined && now() >= handoverDeadline);
    let lastResult: ActorDeliverResult | undefined;
    let sessionEnded = false;

    try {
      await drain();
      if (hasUndispatchedChannelLines(drive.record)) {
        const ended = isSessionEnded(drive.record);
        const updatedChannel = await requireChannelHost(channelHost, sessionId).recover({
          drive,
          nextLineSeq: drive.record.nextLineSeq ?? 0,
          readLines: streamStoredLines(createActorLineStore(storage), sessionId, {
            follow: false,
            startIndex: 0,
          }),
          binding: drive.record.channel!,
          ended,
          sessionId,
        });
        await commitChannel(updatedChannel, (latest) =>
          shouldRetainActorLease(latest, { hasControls: local.controls.length > 0 }),
        );
        if (drive.record.ownerId !== ownerId) {
          await syncAlarm(drive.record);
          return report(
            drive.record,
            false,
            ended ? { exit: { kind: "ended", output: undefined } } : undefined,
          );
        }
      }
      let session = await hydrateHarnessSession(storage, drive.record);
      assertContinuationDrivers(sessionId, session.state, continuations);
      let settledTurn: SettledTurn | undefined;

      while (true) {
        sliceStartChunks = drive.record.historyChunkIds;
        const plan = planActorSlice(drive, session, maxStepsPerTurn);
        const slice = await driver.execute(plan, session);
        const { ended, handover, turn, wakeAt } = await driver.complete(
          plan,
          slice,
          shouldHandover,
        );
        if (ended) sessionEnded = true;
        const released = drive.record.ownerId !== ownerId;
        session = slice.session;
        settledTurn = turn ?? settledTurn;
        settleActiveWaiters(drive, slice.outcome, released, now(), handover ? true : undefined);
        if (ended) settleEndedWaiters(drive, slice.outcome, now());
        const settleInterrupts =
          slice.cancelled === true ||
          (settledTurn !== undefined &&
            local.cancelling.kind === "none" &&
            (interruptWaiters.get(sessionId)?.size ?? 0) > 0);
        const sliceReport =
          released || settleInterrupts
            ? report(drive.record, false, {
                cancelled: slice.cancelled,
                exit: slice.outcome,
                ...(handover && { handover: true as const }),
                settledTurn,
              })
            : undefined;
        if (settleInterrupts) resolveInterruptWaiters(sessionId, sliceReport);
        if (handover && onHandover !== undefined) {
          await Promise.resolve(onHandover(sessionId, wakeAt)).catch((error: unknown) => {
            log.warn("onHandover callback failed", { error, sessionId });
          });
        }
        if (released) {
          lastResult = sliceReport;
          return sliceReport!;
        }
      }
    } catch (error) {
      log.error("actor drive failed", { error, fence, sessionId });
      publisher.closeOpening();
      local.driving -= 1;
      driving = false;
      if (local.driving === 0) {
        local.slice = local.steering = local.activeTurnId = undefined;
      }
      rejectFailedWaiters(drive, error, now());
      await committing.catch(() => undefined);
      const staged = written;
      if (staged !== undefined) {
        const latest = await readRecord(sessionId).catch(() => null);
        if (latest !== null) {
          await deleteHistoryChunks(
            storage,
            chunksOutside(staged, latest?.historyChunkIds, latest?.retiredChunkIds),
          ).catch(() => undefined);
        }
      }
      const dropTaken = staged === undefined ? drive.taken : undefined;
      const releasedOnErr = await casLease((latest) => {
        if (!ownedBy(latest, fence)) return { kind: "done", result: undefined };
        const nextRecord: SessionRecord = {
          ...latest,
          leaseExpiresAt: undefined,
          ownerId: undefined,
          pendingInputs: withoutTakenDelivery(latest.pendingInputs, dropTaken),
          pendingLines: undrainedOf(latest.pendingLines),
          updatedAt: now(),
        };
        return { kind: "write", record: nextRecord, result: nextRecord };
      }).catch(() => undefined);
      if (releasedOnErr !== undefined) await syncAlarm(releasedOnErr);
      throw error;
    } finally {
      await stopHeartbeat();
      if (driving) local.driving -= 1;
      if (local.driving === 0) {
        local.activeTurnId = undefined;
        resolveInterruptWaiters(sessionId, lastResult);
      }
      if (local.driving === 0 && local.controls.length > 0) controls.redrive(sessionId, local);
      else forget(sessionId, local);
      if (sessionEnded && config.onSessionEnded !== undefined) {
        void Promise.resolve(config.onSessionEnded(sessionId)).catch((error: unknown) => {
          log.warn("onSessionEnded callback failed", { error, sessionId });
        });
      }
    }
  }

  async function readRecord(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = await storage.get(sessionStorageKey(sessionId));
    return entry === undefined ? undefined : parseSessionRecord(entry.value);
  }

  return {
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

    deliver: (sessionId, input, options) =>
      claimed(sessionId, async (local) => {
        const detached = options?.detached === true;
        if (detached && options?.abortSignal?.aborted === true) {
          throw options.abortSignal.reason;
        }
        const { addressed, deliveryId } = addressDeliveryInput(
          input,
          options?.channelMeta,
          options?.idempotencyKey,
          options?.userStatePatch,
        );
        const pending =
          !detached || options?.abortSignal !== undefined
            ? registerDeliveryWaiter(local, deliveryId, options?.abortSignal)
            : undefined;
        const claim = (await acquire(sessionId, {
          input: addressed,
          requireExisting: options?.requireExisting,
        }).catch((error: unknown) => {
          pending?.leave();
          throw error;
        }))!;
        if (claim.acquired) {
          if (pending !== undefined) pending.waiter.fence = claim.record.fence;
          driveClaimed(sessionId, claim, local).catch((error: unknown) => {
            pending?.leave();
            if (!detached) pending?.waiter.reject(error);
          });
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
        options?.onAccepted?.({
          ...(claim.ended !== true && {
            duplicate: claim.duplicate === true || duplicateWithDifferentId,
          }),
          ...(duplicateWithDifferentId && { duplicateWithDifferentId: true as const }),
          ...(claim.notActive === true && { sessionNotActive: true as const }),
          nextLineSeq: claim.record.nextLineSeq,
        });
        if (!claim.acquired) {
          if (claim.ended === true) {
            pending?.leave();
            return report(claim.record, false, {
              deliveryId,
              exit: { kind: "ended", output: undefined },
            });
          }
          if (
            claim.duplicate === true ||
            claim.record.ownerId !== ownerId ||
            local.driving === 0 ||
            local.fence !== claim.record.fence
          ) {
            pending?.leave();
            return {
              ...report(claim.record, claim.duplicate !== true, { deliveryId }),
              duplicate: claim.duplicate,
            };
          }
          if (pending !== undefined) pending.waiter.fence = claim.record.fence;
          if (
            hasTurnPayload(addressed) &&
            canAdmitDuringActiveTurn(
              claim.record.state,
              addressed,
              local.activeTurnAuth,
              claim.record.auth,
            )
          ) {
            local.steering?.abort();
          }
          if (detached) return report(claim.record, true, { deliveryId });
        } else if (detached) {
          return report(claim.record, false, { deliveryId });
        }
        return await pending!.outcome.catch(attachDeliveryIdOnError(deliveryId));
      }),

    end: (sessionId, reason, deliveryId) =>
      controls.runControl(sessionId, {
        ...(deliveryId !== undefined && { deliveryId }),
        kind: "end",
        reason,
      }),
    getRecord: readRecord,
    getTurnState: async (sessionId) =>
      projectActiveTurnFromRecord(await readRecord(sessionId), now()),

    async interrupt(sessionId, interruptOptions) {
      const pending: {
        cleanup?: () => void;
        wait?: Promise<ActorDeliverResult | undefined>;
      } = {};
      const result = await controls.cancel(sessionId, {
        ...interruptOptions,
        onMatch() {
          interruptOptions?.onMatch?.();
          const existing = interruptWaiters.get(sessionId);
          const waiters = existing ?? new Set();
          if (existing === undefined) interruptWaiters.set(sessionId, waiters);
          pending.wait = new Promise<ActorDeliverResult | undefined>((resolve) => {
            const finish = (settled: ActorDeliverResult | undefined) => {
              waiters.delete(finish);
              if (waiters.size === 0 && interruptWaiters.get(sessionId) === waiters) {
                interruptWaiters.delete(sessionId);
              }
              resolve(settled);
            };
            waiters.add(finish);
            pending.cleanup = () => finish(undefined);
          });
        },
      });
      if (result !== undefined) {
        pending.cleanup?.();
        return result;
      }
      return pending.wait === undefined ? undefined : await pending.wait;
    },

    scanDueAlarms: (at = now()) =>
      scanAlarmIndex(
        storage,
        at,
        isSessionEnded,
        (error, key) => {
          log.warn("skipped an unreadable session record while scanning alarms", { error, key });
        },
        isOwnerAlive,
      ),

    wake: (sessionId, options) =>
      claimed(sessionId, async (local) => {
        const claim = await acquire(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveClaimed(sessionId, claim, local, options?.abortSignal, "background");
      }),
  };
}
