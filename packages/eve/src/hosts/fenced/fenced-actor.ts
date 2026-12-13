import type { ModelMessage } from "ai";

import type { SessionCapabilities } from "#shared/session-types.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { HostPorts } from "#context/core-host.js";
import { createActorSliceDriver, type ActorSliceCommit } from "#hosts/fenced/actor-slice-driver.js";
import { createActorPublisher } from "#hosts/fenced/actor-publisher.js";
import type {
  ControlDelivery,
  HarnessStepInput,
  HarnessToolMap,
  KernelConfig,
  SessionPublication,
  SettledTurn,
  StepOutcome,
} from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { encodeLineBytes } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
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

const log = createLogger("execution.fenced-actor");

export interface FencedActorConfig {
  readonly storage: SessionStorage;
  readonly agent: SessionAgent;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly tools: HarnessToolMap;
  readonly continuations?: readonly ContinuationDriver[];
  readonly externalUsage?: KernelConfig["externalUsage"];
  readonly hostPorts?: HostPorts;
  readonly capabilities?: SessionCapabilities;
  readonly leaseMs?: number;
  readonly maxDurationMs?: number;
  readonly handoverReserveMs?: number;
  readonly abortSliceOnShutdown?: boolean;
  readonly shutdownSignal?: AbortSignal;
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  readonly maxStepsPerSlice?: number;
  readonly maxStepsPerTurn?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly isOwnerAlive?: (ownerId: string) => Promise<boolean> | boolean;
  readonly rootSessionIdOf?: (sessionId: string) => string | undefined;
  readonly channelHost?: ActorChannelHost;
  readonly lines?: Pick<ActorLineStore, "drain" | "emitProgress">;
  readonly onEvent?: (
    sessionId: string,
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
    context?: { readonly beforeView: SessionView },
  ) => Promise<void> | void;
  readonly openOnModelStart?: boolean;
  readonly runtimeIdentity?: KernelConfig["runtimeIdentity"];
  readonly storeProgress?: boolean;
  readonly takeIdleCount?: import("./actor-shared.js").IdleInputCountSelector;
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
  readonly nextLineSeq?: number;
}

export interface FencedActorRuntime {
  deliver(
    sessionId: string,
    input: HarnessStepInput,
    options?: {
      readonly abortSignal?: AbortSignal;
      readonly channelMeta?: ChannelDeliveryMeta;
      readonly onAccepted?: (accepted: ActorAccepted) => void;
    },
  ): Promise<ActorDeliverResult>;
  wake(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult | undefined>;
  cancel(
    sessionId: string,
    options?: { readonly turnId?: string | null; readonly onMatch?: () => void },
  ): Promise<ActorDeliverResult | undefined>;
  clear(sessionId: string, delivery?: ControlDelivery): Promise<ActorDeliverResult>;
  compact(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal; readonly delivery?: ControlDelivery },
  ): Promise<ActorDeliverResult>;
  end(sessionId: string, reason?: string, delivery?: ControlDelivery): Promise<ActorDeliverResult>;
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  getRecord(sessionId: string): Promise<SessionRecord | undefined>;
}

type LocalSession = BaseLocalSession<ActorDeliverResult>;

interface Claim {
  readonly acquired: boolean;
  readonly duplicate?: true;
  readonly ended?: true;
  readonly record: SessionRecord;
  readonly version?: string;
}

export function createFencedActorRuntime(config: FencedActorConfig): FencedActorRuntime {
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const handoverReserveMs = config.handoverReserveMs ?? 5_000;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const now = config.now ?? (() => Date.now());
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const syncAlarm = async (record: SessionRecord) => {
    const ended = isSessionEnded(record);
    const nextWake = alarmWakeAtOf(record, ended);
    const nextOwner =
      !ended && record.ownerId !== undefined && record.leaseExpiresAt !== undefined
        ? record.ownerId
        : undefined;
    await syncAlarmIndex(
      config.storage,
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
    cancelling: false,
    claims: 0,
    controls: [],
    driving: 0,
    waiters: new Map(),
  }));

  const assertOwnedActor = (sessionId: string, existing: SessionRecord | undefined) => {
    if (
      existing?.actorName !== undefined &&
      config.agent.name !== undefined &&
      existing.actorName !== config.agent.name
    ) {
      throw new Error(
        `Session "${sessionId}" belongs to actor "${existing.actorName}", not "${config.agent.name}".`,
      );
    }
  };

  const initialRecord = (sessionId: string, ts: number) =>
    createInitialSessionRecord(sessionId, ts, {
      actorName: config.agent.name,
      rootSessionId: config.rootSessionIdOf?.(sessionId),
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
    casSessionRecord(config.storage, sessionId, plan, {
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
    } = {},
  ): Promise<Claim | undefined> {
    let intentFence: number | undefined;
    const existingEntry = await config.storage.get(sessionStorageKey(sessionId));
    const existingRecord =
      existingEntry === undefined ? undefined : parseSessionRecord(existingEntry.value);
    let deadLease: { readonly fence: number; readonly ownerId: string } | undefined;
    if (
      existingRecord !== undefined &&
      (!isSessionEnded(existingRecord) || hasUndispatchedChannelLines(existingRecord)) &&
      existingRecord.ownerId !== undefined &&
      existingRecord.ownerId !== ownerId &&
      isSessionLeaseActive(existingRecord, now()) &&
      config.isOwnerAlive !== undefined
    ) {
      const alive = await Promise.resolve(config.isOwnerAlive(existingRecord.ownerId)).catch(
        () => true,
      );
      if (!alive) {
        deadLease = { fence: existingRecord.fence, ownerId: existingRecord.ownerId };
      }
    }
    if (
      (existingRecord !== undefined &&
        (!isSessionEnded(existingRecord) || hasUndispatchedChannelLines(existingRecord))) ||
      opts.input !== undefined ||
      opts.create === true
    ) {
      intentFence = (existingRecord?.fence ?? 0) + 1;
      if (!(await syncAlarmIndex(config.storage, sessionId, intentFence, 0, now()))) {
        throw new Error(`Failed to persist the recovery alarm for session "${sessionId}".`);
      }
    }
    let version: string | undefined;
    const claim = await casSessionRecord<Claim | undefined>(
      config.storage,
      sessionId,
      (existing) => {
        if (existing === undefined && opts.input === undefined && opts.create !== true) {
          return { kind: "done", result: undefined };
        }
        assertOwnedActor(sessionId, existing);
        assertChannelBindingMatch(existing, opts.input?.channelMeta);
        if (
          existing !== undefined &&
          isSessionEnded(existing) &&
          !(
            opts.input === undefined &&
            opts.cancel === undefined &&
            hasUndispatchedChannelLines(existing)
          )
        ) {
          return { kind: "done", result: { acquired: false, ended: true, record: existing } };
        }
        const ts = now();
        const current = existing ?? {
          ...initialRecord(sessionId, ts),
          ...(config.lines !== undefined && { nextLineSeq: 0 }),
        };
        const id = deliveryIdOf(opts.input);
        const active =
          isSessionLeaseActive(current, ts) &&
          !(
            deadLease !== undefined &&
            current.ownerId === deadLease.ownerId &&
            current.fence === deadLease.fence
          );
        const queued =
          id !== undefined &&
          current.pendingInputs.some(
            (pending) =>
              deliveryIdOf(pending) === id ||
              (pending.deliveries ?? []).some((delivery) => delivery.deliveryId === id),
          );
        if (
          (id !== undefined && current.deliveredIds?.includes(id) === true) ||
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
      await syncAlarmIndex(config.storage, sessionId, intentFence, undefined).catch(
        () => undefined,
      );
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
    forget,
    now,
    async (id) => (await acquire(id, { create: true }))!,
    (id, turnId) => acquire(id, { cancel: turnId ?? true }),
    (id, claim, local) => driveClaimed(id, claim, local),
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
        if (config.lines !== undefined) await config.lines.drain(committed, progress);
        else await drainPendingLines(config.storage, sessionId, committed);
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
    const store = config.storeProgress === true;
    const publisher = createActorPublisher({
      sessionId,
      now,
      onEvent: config.onEvent,
      log,
      openOnModelStart: config.openOnModelStart,
      progress:
        config.lines !== undefined || config.channelHost?.dispatchProgress !== undefined
          ? {
              bufferAll: store,
              kind: store ? "stored" : "ephemeral",
              emit: (event) => {
                config.lines?.emitProgress(sessionId, [event]);
                return dispatchChannelProgress(config.channelHost, log, {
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
        if (hasChannelWork) requireChannelHost(config.channelHost, sessionId);
        const baseLineSeq =
          (config.lines !== undefined || hasChannelWork) && previous.nextLineSeq === undefined
            ? await storedLineCount(config.storage, sessionId)
            : 0;
        const historyChunkIds = await saveHistoryChunks(
          config.storage,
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
          if (config.lines !== undefined || nextLineSeq !== undefined || hasChannelWork) {
            const first = nextLineSeq ?? baseLineSeq;
            const at = new Date(ts).toISOString();
            const staged: { readonly seq: number; readonly encoded: string }[] = [];
            const stage = (line: Parameters<typeof encodeLineBytes>[0]) => {
              const seq = first + staged.length;
              staged.push({ encoded: bytesToBase64(encodeLineBytes(line)), seq });
              return seq;
            };
            for (const item of flushed) {
              if (item.progress) {
                const after = store
                  ? stage({ progress: item.publication }) + 1
                  : first + staged.length;
                if (!store) stagedProgress.push({ after, events: [item.publication] });
                if (hasChannelWork) {
                  channelItems.push({
                    event: item.publication,
                    kind: "progress",
                    nextLineSeq: after,
                  });
                }
                continue;
              }
              for (const line of linesOf(item.publication, at)) {
                const seq = stage(line);
                if (hasChannelWork) channelItems.push({ kind: "line", line, seq });
              }
            }
            nextLineSeq = first + staged.length;
            throughSeq = nextLineSeq - 1;
            if (staged.length > 0) pendingLines = [...(pendingLines ?? []), ...staged];
          }
          const checkpoint = projectActorCheckpoint(latest, {
            ...entry,
            facts,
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
          config.storage,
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
          const updatedChannel = await config.channelHost!.dispatchCommitted({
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
      config,
      drive,
      { publisher, commit },
      leaseLost.signal,
      claimSignal,
      priority,
    );
    const driveStartedAt = now();
    const handoverDeadline =
      config.maxDurationMs !== undefined
        ? driveStartedAt + Math.max(0, config.maxDurationMs - handoverReserveMs)
        : undefined;
    const shouldHandover = () =>
      config.shutdownSignal?.aborted === true ||
      (handoverDeadline !== undefined && now() >= handoverDeadline);

    try {
      await drain();
      if (hasUndispatchedChannelLines(drive.record)) {
        const ended = isSessionEnded(drive.record);
        const updatedChannel = await requireChannelHost(config.channelHost, sessionId).recover({
          drive,
          nextLineSeq: drive.record.nextLineSeq ?? 0,
          readLines: streamStoredLines(createActorLineStore(config.storage), sessionId, {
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
      let session = await hydrateHarnessSession(config.storage, drive.record);
      assertContinuationDrivers(sessionId, session.state, config.continuations);
      let settledTurn: SettledTurn | undefined;

      while (true) {
        sliceStartChunks = drive.record.historyChunkIds;
        const plan = planActorSlice(
          drive,
          session,
          maxStepsPerTurn,
          undefined,
          config.takeIdleCount,
        );
        const slice = await driver.execute(plan, session);
        const { ended, handover, turn, wakeAt } = await driver.complete(
          plan,
          slice,
          shouldHandover,
        );
        const released = drive.record.ownerId !== ownerId;
        session = slice.session;
        settledTurn = turn ?? settledTurn;
        settleActiveWaiters(drive, slice.outcome, released, now(), handover ? true : undefined);
        if (ended) settleEndedWaiters(drive, slice.outcome, now());
        if (handover && config.onHandover !== undefined) {
          await Promise.resolve(config.onHandover(sessionId, wakeAt)).catch((error: unknown) => {
            log.warn("onHandover callback failed", { error, sessionId });
          });
        }
        if (!released && !handover && config.shutdownSignal?.aborted === true) {
          const releasedRecord = await casLease((latest) => {
            if (!ownedBy(latest, fence)) return { kind: "done", result: undefined };
            const next: SessionRecord = {
              ...latest,
              leaseExpiresAt: undefined,
              ownerId: undefined,
              updatedAt: now(),
            };
            return { kind: "write", record: next, result: next };
          });
          if (releasedRecord !== undefined) {
            drive.record = releasedRecord;
            await syncAlarm(releasedRecord);
          }
        }
        if (released || handover || config.shutdownSignal?.aborted === true) {
          return report(drive.record, false, {
            cancelled: slice.cancelled,
            exit: slice.outcome,
            ...((handover || config.shutdownSignal?.aborted === true) && {
              handover: true as const,
            }),
            settledTurn,
          });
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
            config.storage,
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
      if (local.driving === 0) local.activeTurnId = undefined;
      if (local.driving === 0 && local.controls.length > 0) controls.redrive(sessionId, local);
      else forget(sessionId, local);
    }
  }

  async function readRecord(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = await config.storage.get(sessionStorageKey(sessionId));
    return entry === undefined ? undefined : parseSessionRecord(entry.value);
  }

  return {
    cancel: controls.cancel,
    clear: (id, delivery) =>
      controls.runControl(id, delivery ? { delivery, kind: "clear" } : "clear"),
    compact: (id, opts) =>
      controls.runControl(
        id,
        opts?.delivery ? { delivery: opts.delivery, kind: "compact" } : "compact",
        opts,
      ),

    deliver: (sessionId, input, options) =>
      claimed(sessionId, async (local) => {
        const { addressed, deliveryId } = addressDeliveryInput(input, options?.channelMeta);
        const { leave, outcome, waiter } = registerDeliveryWaiter(
          local,
          deliveryId,
          options?.abortSignal,
        );
        const claim = (await acquire(sessionId, { input: addressed }).catch((error: unknown) => {
          leave();
          throw error;
        }))!;
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          driveClaimed(sessionId, claim, local).catch((error: unknown) => {
            leave();
            waiter.reject(error);
          });
        }
        options?.onAccepted?.({ nextLineSeq: claim.record.nextLineSeq });
        if (!claim.acquired) {
          if (claim.ended === true) {
            leave();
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
            leave();
            return {
              ...report(claim.record, claim.duplicate !== true, { deliveryId }),
              duplicate: claim.duplicate,
            };
          }
          waiter.fence = claim.record.fence;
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
        }
        return await outcome.catch(attachDeliveryIdOnError(deliveryId));
      }),

    end: (sessionId, reason, delivery) =>
      controls.runControl(sessionId, { kind: "end", reason, delivery }),
    getRecord: readRecord,

    scanDueAlarms: (at = now()) =>
      scanAlarmIndex(
        config.storage,
        at,
        isSessionEnded,
        (error, key) => {
          log.warn("skipped an unreadable session record while scanning alarms", { error, key });
        },
        config.isOwnerAlive,
      ),

    wake: (sessionId, options) =>
      claimed(sessionId, async (local) => {
        const claim = await acquire(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveClaimed(sessionId, claim, local, options?.abortSignal, "background");
      }),
  };
}
