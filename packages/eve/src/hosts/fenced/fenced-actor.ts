import type { ModelMessage } from "ai";

import type { SessionCapabilities } from "#shared/session-types.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { hasNativeAsyncContext } from "#context/container.js";
import type { HostPorts } from "#context/core-host.js";
import { runCoreStep, type CoreSnapshot } from "#execution/core/core-step.js";
import { runningStepCheckpoint } from "#execution/tool-port/call-executor.js";
import { eventsOf } from "#harness/publication.js";
import type {
  HarnessStepInput,
  HarnessToolMap,
  KernelConfig,
  SessionPublication,
  SettledTurn,
  StepOutcome,
} from "#harness/types.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createLogger } from "#context/logging.js";
import { encodeLineBytes } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { bytesToBase64 } from "#shared/bytes.js";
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
  type ActorDriveState,
  type ActorOutcome,
  type BaseLocalSession,
} from "./actor-shared.js";
import {
  drainPendingLines,
  storedLineCount,
  type StagedLineProgress,
  type StoredLineStore,
} from "./session-lines.js";
import {
  alarmWakeAtOf,
  canAdmitDuringActiveTurn,
  casSessionRecord,
  chunksOutside,
  createInitialSessionRecord,
  deleteHistoryChunks,
  deliveryIdOf,
  fromPendingDelivery,
  hasTurnPayload,
  hydrateHarnessSession,
  isSessionLeaseActive,
  joinSessionContext,
  parseSessionRecord,
  saveHistoryChunks,
  scanAlarmIndex,
  splitSessionContext,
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
  readonly shutdownSignal?: AbortSignal;
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  readonly maxStepsPerSlice?: number;
  readonly maxStepsPerTurn?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
  readonly isOwnerAlive?: (ownerId: string) => Promise<boolean> | boolean;
  readonly rootSessionIdOf?: (sessionId: string) => string | undefined;
  readonly lines?: Pick<StoredLineStore, "drain" | "emitProgress">;
  readonly onEvent?: (
    sessionId: string,
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
    context?: { readonly beforeView: SessionView },
  ) => Promise<void> | void;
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
      readonly onAccepted?: (accepted: ActorAccepted) => void;
    },
  ): Promise<ActorDeliverResult>;
  wake(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult | undefined>;
  cancel(sessionId: string): Promise<ActorDeliverResult | undefined>;
  clear(sessionId: string): Promise<ActorDeliverResult>;
  compact(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult>;
  end(sessionId: string, reason?: string): Promise<ActorDeliverResult>;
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
  const maxStepsPerSlice =
    config.maxStepsPerSlice ?? (hasNativeAsyncContext ? DEFAULT_MAX_STEPS_PER_SLICE : 1);
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const now = config.now ?? (() => Date.now());
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const lastAlarmWake = new Map<string, string | undefined>();
  const syncAlarm = async (record: SessionRecord) => {
    const ended = isSessionEnded(record);
    const nextWake = alarmWakeAtOf(record, ended);
    const nextOwner =
      !ended && record.ownerId !== undefined && record.leaseExpiresAt !== undefined
        ? record.ownerId
        : undefined;
    const cacheKey = `${record.sessionId}:${record.fence}`;
    const cacheVal = nextWake === undefined ? undefined : `${nextWake}\0${nextOwner ?? ""}`;
    if (lastAlarmWake.has(cacheKey) && lastAlarmWake.get(cacheKey) === cacheVal) {
      return;
    }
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
    if (cacheVal === undefined) lastAlarmWake.delete(cacheKey);
    else {
      lastAlarmWake.delete(cacheKey);
      lastAlarmWake.set(cacheKey, cacheVal);
      if (lastAlarmWake.size > 4096) {
        const oldest = lastAlarmWake.keys().next().value;
        if (oldest !== undefined) lastAlarmWake.delete(oldest);
      }
    }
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
      readonly cancel?: true;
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
      !isSessionEnded(existingRecord) &&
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
      (existingRecord !== undefined && !isSessionEnded(existingRecord)) ||
      opts.input !== undefined ||
      opts.create === true
    ) {
      intentFence = (existingRecord?.fence ?? 0) + 1;
      await syncAlarmIndex(config.storage, sessionId, intentFence, 0, now());
      lastAlarmWake.set(`${sessionId}:${intentFence}`, "0\0");
    }
    const writtenRef: { current?: KnownSessionRecord } = {};
    const claim = await casWith<Claim | undefined>(
      sessionId,
      (existing) => {
        if (existing === undefined && opts.input === undefined && opts.create !== true) {
          return { kind: "done", result: undefined };
        }
        assertOwnedActor(sessionId, existing);
        if (existing !== undefined && isSessionEnded(existing)) {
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
          id !== undefined && current.pendingInputs.some((pending) => deliveryIdOf(pending) === id);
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
        if (active) {
          if (
            opts.input === undefined &&
            (opts.cancel !== true || current.cancelRequested === true)
          ) {
            return { kind: "done", result: { acquired: false, record: current } };
          }
          const record: SessionRecord = {
            ...current,
            cancelRequested: opts.cancel === true ? true : current.cancelRequested,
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
      writtenRef,
    );
    if (claim !== undefined && (!claim.acquired || claim.record.fence !== intentFence)) {
      await syncAlarm(claim.record);
    }
    if (intentFence !== undefined && claim !== undefined && claim.record.fence > intentFence) {
      await syncAlarmIndex(config.storage, sessionId, intentFence, undefined).catch(
        () => undefined,
      );
      lastAlarmWake.delete(`${sessionId}:${intentFence}`);
    }
    return claim === undefined || writtenRef.current === undefined
      ? claim
      : { ...claim, version: writtenRef.current.version };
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

  const observe = createSafeSessionObserver(config.onEvent, log);

  const controls = createActorControls(
    claimed,
    forget,
    now,
    async (id) => (await acquire(id, { create: true }))!,
    (id) => acquire(id, { cancel: true }),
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
    type BufferedEntry =
      | readonly [publication: SessionPublication, messages?: readonly ModelMessage[]]
      | readonly [
          publication: SessionPublication,
          messages: readonly ModelMessage[] | undefined,
          live: true,
        ];
    let buffered: BufferedEntry[] = [];
    let committing: Promise<void> = Promise.resolve();
    let pendingCommits = 0;
    const opening = createOpeningCheckpointScheduler(
      () => buffered.at(-1)?.[2] === true,
      (error) => log.warn("an opening checkpoint failed", { error, fence, sessionId }),
    );

    const commit = (
      snapshot: CoreSnapshot,
      runnable: boolean,
      wakeAt: number | undefined,
      turnSteps: SessionRecord["turnSteps"],
      sliceEnd: boolean,
      cancelled?: true,
      forceRelease = false,
    ): Promise<void> => {
      const flushed = buffered;
      buffered = [];
      const events = flushed.flatMap((entry) => (entry[2] === true ? [] : [eventsOf(entry[0])]));
      const projection = storedProjection(snapshot.session.state);
      const ended = projection.view.session.status === "ended";
      pendingCommits += 1;
      committing = committing.then(async () => {
        try {
          written = [];
          const previous = drive.record;
          const baseLineSeq =
            config.lines !== undefined && previous.nextLineSeq === undefined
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
          const nextContext = splitSessionContext(snapshot.serializedContext);
          drive.record = await casLease((latest) => {
            if (!ownedBy(latest, fence)) throw lostLease();
            const ts = now();
            const { cancelRequested, deliveredIds, leased, pendingInputs } =
              computeCommitTransition(
                latest,
                drive.taken,
                projection,
                runnable,
                ended,
                cancelled,
                local.controls.length,
                forceRelease,
                snapshot.session.state,
                nextContext,
              );
            let nextLineSeq = latest.nextLineSeq;
            let pendingLines = undrainedOf(latest.pendingLines);
            let linesClosed = latest.linesClosed;
            stagedProgress = [];
            if (config.lines !== undefined || nextLineSeq !== undefined) {
              const first = nextLineSeq ?? baseLineSeq;
              const at = new Date(ts).toISOString();
              const staged: { readonly seq: number; readonly encoded: string }[] = [];
              for (const entry of flushed) {
                if (entry[2] === true) {
                  stagedProgress.push({
                    after: first + staged.length,
                    events: eventsOf(entry[0]),
                  });
                  continue;
                }
                for (const line of linesOf(eventsOf(entry[0]), at)) {
                  staged.push({
                    encoded: bytesToBase64(encodeLineBytes(line)),
                    seq: first + staged.length,
                  });
                }
              }
              nextLineSeq = first + staged.length;
              if (staged.length > 0) pendingLines = [...(pendingLines ?? []), ...staged];
              if (ended) linesClosed = true;
            }
            const next: SessionRecord = {
              ...(latest.actorName !== undefined && { actorName: latest.actorName }),
              ...(snapshot.activeUploadPolicy !== undefined &&
                !ended && { activeUploadPolicy: snapshot.activeUploadPolicy }),
              ...(nextContext.auth !== undefined && { auth: nextContext.auth }),
              cancelRequested,
              compaction: snapshot.session.compaction,
              continuationToken: snapshot.session.continuationToken,
              deliveredIds,
              fence,
              ...(nextContext.harnessState !== undefined && {
                harnessState: nextContext.harnessState,
              }),
              hasRunnableWork: !ended && runnable ? true : undefined,
              historyChunkIds,
              leaseExpiresAt: leased ? ts + leaseMs : undefined,
              linesClosed,
              nextLineSeq,
              ...(snapshot.session.outputSchema !== undefined &&
                activeTurnIdOf(storedProjection(snapshot.session.state)) !== undefined && {
                  outputSchema: snapshot.session.outputSchema,
                }),
              ownerId: leased ? ownerId : undefined,
              pendingInputs,
              pendingLines: pendingLines?.length ? pendingLines : undefined,
              ...(nextContext.reactions !== undefined && { reactions: nextContext.reactions }),
              retiredChunkIds: chunksOutside(
                [
                  ...(sliceEnd ? sliceStartChunks : (latest.retiredChunkIds ?? [])),
                  ...latest.historyChunkIds,
                ],
                historyChunkIds,
              ),
              ...(latest.rootSessionId !== undefined && { rootSessionId: latest.rootSessionId }),
              schemaVersion: latest.schemaVersion,
              sessionId,
              state: snapshot.session.state,
              turnSteps: ended ? undefined : turnSteps,
              updatedAt: ts,
              ...(nextContext.userState !== undefined && { userState: nextContext.userState }),
              wakeAt: ended ? undefined : wakeAt,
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
          if (config.onEvent !== undefined && flushed.length > 0) {
            const context = { beforeView: storedProjection(previous.state).view };
            for (const entry of flushed) {
              await observe(sessionId, entry[0], entry[1], entry[2] === true ? undefined : context);
            }
          }
          if (pendingCommits === 1 && buffered.length > 0 && buffered.every((e) => e[2] === true)) {
            const late = buffered;
            buffered = [];
            for (const [publication, messages] of late) {
              config.lines?.emitProgress(sessionId, eventsOf(publication));
              await observe(sessionId, publication, messages);
            }
          }
          await snapshot.react(events.flat()).catch((error: unknown) => {
            log.warn("the harness event handlers failed", { error, sessionId });
          });
        } finally {
          pendingCommits -= 1;
        }
      });
      return committing;
    };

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
      let session = await hydrateHarnessSession(config.storage, drive.record);
      assertContinuationDrivers(sessionId, session.state, config.continuations);
      let serializedContext = joinSessionContext(drive.record);
      let settledTurn: SettledTurn | undefined;

      while (true) {
        sliceStartChunks = drive.record.historyChunkIds;
        const plan = planActorSlice(drive, session, maxStepsPerTurn);
        local.slice = new AbortController();
        local.steering = new AbortController();

        let sliceOpen = true;
        const slice = await runCoreStep({
          abortSignal: collectSliceAbortSignal(drive, plan, leaseLost.signal, claimSignal),
          agent: config.agent,
          capabilities: config.capabilities,
          checkpoint: async (snapshot) => {
            if (sliceOpen) await commit(snapshot, true, undefined, drive.record.turnSteps, false);
          },
          continuations: config.continuations,
          control: plan.control,
          externalUsage: config.externalUsage,
          hostPorts: config.hostPorts,
          input: fromPendingDelivery(drive.taken),
          maxSteps: maxStepsPerSlice,
          now,
          priority,
          onEvent: (publication, messages) => {
            if (!sliceOpen) return;
            if (Array.isArray(publication)) {
              buffered.push([publication, messages]);
              return;
            }
            if (config.lines !== undefined && (buffered.length > 0 || pendingCommits > 0)) {
              buffered.push([publication, messages, true]);
              if (buffered.some((entry) => entry[2] !== true)) {
                opening.openSoon(runningStepCheckpoint());
              }
              return;
            }
            config.lines?.emitProgress(sessionId, eventsOf(publication));
            return observe(sessionId, publication, messages);
          },
          resolveModel: config.resolveModel,
          serializedContext,
          session,
          steeringSignal: local.steering.signal,
          stop: plan.stop,
          tools: config.tools,
          ...(drive.record.activeUploadPolicy !== undefined && {
            uploadPolicy: drive.record.activeUploadPolicy,
          }),
        }).finally(() => {
          sliceOpen = false;
          opening.close();
        });
        local.slice = local.steering = undefined;
        if (plan.stop === "cancel" || slice.cancelled === true) local.cancelling = false;

        const { after, afterTurnId, latestTurnId, turnSteps } = resolveCompletedSliceMeta(
          drive,
          plan,
          slice.session.state,
          slice.stepsRun,
        );
        const ended = after.view.session.status === "ended";
        const handover = !ended && slice.outcome.kind === "continue" && shouldHandover();
        const handoverWakeAt = handover ? now() : undefined;
        const stepWakeAt = slice.outcome.kind === "waiting" ? slice.outcome.wakeAt : undefined;
        const effectiveWakeAt =
          stepWakeAt !== undefined && slice.idleWakeAt !== undefined
            ? Math.min(stepWakeAt, slice.idleWakeAt)
            : (stepWakeAt ?? slice.idleWakeAt);
        await commit(
          slice,
          slice.outcome.kind === "continue",
          handover ? handoverWakeAt : effectiveWakeAt,
          turnSteps,
          true,
          slice.cancelled,
          handover,
        );
        await syncAlarm(drive.record);
        session = slice.session;
        serializedContext = joinSessionContext(drive.record);
        settledTurn =
          finishSliceOutcome(
            drive,
            afterTurnId,
            latestTurnId,
            slice.outcome,
            slice.cancelled,
            now(),
          ) ?? settledTurn;
        const released = drive.record.ownerId !== ownerId;
        settleActiveWaiters(drive, slice.outcome, released, now(), handover ? true : undefined);
        if (ended) settleEndedWaiters(drive, slice.outcome, now());
        if (handover && config.onHandover !== undefined) {
          await Promise.resolve(config.onHandover(sessionId, handoverWakeAt)).catch(
            (error: unknown) => {
              log.warn("onHandover callback failed", { error, sessionId });
            },
          );
        }
        if (released) {
          return report(drive.record, false, {
            cancelled: slice.cancelled,
            exit: slice.outcome,
            ...(handover && { handover: true as const }),
            settledTurn,
          });
        }
      }
    } catch (error) {
      log.error("actor drive failed", { error, fence, sessionId });
      opening.close();
      local.driving -= 1;
      driving = false;
      if (local.driving === 0) local.slice = local.steering = undefined;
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
        const pendingInputs =
          dropTaken === undefined
            ? latest.pendingInputs
            : (() => {
                const takenId = deliveryIdOf(dropTaken);
                const idx =
                  takenId !== undefined
                    ? latest.pendingInputs.findIndex((entry) => deliveryIdOf(entry) === takenId)
                    : 0;
                if (idx < 0) return latest.pendingInputs;
                return [
                  ...latest.pendingInputs.slice(0, idx),
                  ...latest.pendingInputs.slice(idx + 1),
                ];
              })();
        const nextRecord: SessionRecord = {
          ...latest,
          leaseExpiresAt: undefined,
          ownerId: undefined,
          pendingInputs,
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
    clear: (sessionId) => controls.runControl(sessionId, "clear"),
    compact: (sessionId, options) => controls.runControl(sessionId, "compact", options),

    deliver: (sessionId, input, options) =>
      claimed(sessionId, async (local) => {
        const { addressed, deliveryId } = addressDeliveryInput(input);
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

    end: (sessionId, reason) => controls.runControl(sessionId, { kind: "end", reason }),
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
