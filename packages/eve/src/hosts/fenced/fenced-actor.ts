import type { ModelMessage } from "ai";

import type { SessionCapabilities } from "#shared/session-types.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { HostPorts } from "#context/core-host.js";
import {
  runCoreStep,
  type CoreControl,
  type CoreSnapshot,
  type CoreStop,
} from "#execution/core/core-step.js";
import { eventsOf } from "#harness/publication.js";
import { sessionView } from "#harness/session-machine/commit.js";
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
import { encodeLineBytes, type UserPart } from "#protocol/session-events/envelope.js";
import { linesOf } from "#protocol/session-lines.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { drainPendingLines, storedLineCount, type StoredLineStore } from "./session-lines.js";
import {
  casSessionRecord,
  chunksOutside,
  createInitialSessionRecord,
  deleteHistoryChunks,
  deliveryIdOf,
  deriveSessionStatus,
  hydrateHarnessSession,
  isSessionDue,
  isSessionLeaseActive,
  parseSessionRecord,
  saveHistoryChunks,
  SESSION_KEY_PREFIX,
  type SessionActorStatus,
  type SessionRecord,
  sessionStorageKey,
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
  readonly maxStepsPerSlice?: number;
  readonly maxStepsPerTurn?: number;
  readonly now?: () => number;
  readonly ownerId?: string;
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
  readonly exit?: StepOutcome;
  readonly settledTurn?: SettledTurn;
  readonly wakeAt?: number;
  readonly openInteractionIds: readonly string[];
}

type Outcome = Pick<ActorDeliverResult, "cancelled" | "deliveryId" | "exit" | "settledTurn">;

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_STEPS_PER_SLICE = 1;
const DEFAULT_MAX_STEPS_PER_TURN = 50;
const DELIVERED_ID_LIMIT = 256;

export interface FencedActorRuntime {
  deliver(
    sessionId: string,
    input: HarnessStepInput,
    options?: { readonly abortSignal?: AbortSignal },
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

interface Waiter {
  fence?: number;
  readonly resolve: (result: ActorDeliverResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

interface ControlRequest {
  readonly control: CoreControl;
  readonly resolve: (result: ActorDeliverResult) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

interface LocalSession {
  claims: number;
  driving: number;
  fence?: number;
  cancelling: boolean;
  slice?: AbortController;
  steering?: AbortController;
  readonly controls: ControlRequest[];
  readonly waiters: Map<string, Set<Waiter>>;
}

interface Claim {
  readonly acquired: boolean;
  readonly duplicate?: true;
  readonly ended?: true;
  readonly record: SessionRecord;
}

function isSessionEnded(record: SessionRecord | undefined): boolean {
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

export function createFencedActorRuntime(config: FencedActorConfig): FencedActorRuntime {
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const maxStepsPerSlice = config.maxStepsPerSlice ?? DEFAULT_MAX_STEPS_PER_SLICE;
  const maxStepsPerTurn = config.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
  const now = config.now ?? (() => Date.now());
  const ownerId = config.ownerId ?? `owner:${crypto.randomUUID()}`;
  const locals = new Map<string, LocalSession>();

  const localOf = (sessionId: string): LocalSession => {
    let local = locals.get(sessionId);
    if (local === undefined) {
      local = { cancelling: false, claims: 0, controls: [], driving: 0, waiters: new Map() };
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

  function acquireOrEnqueue(sessionId: string, input: HarnessStepInput): Promise<Claim>;
  function acquireOrEnqueue(
    sessionId: string,
    input?: undefined,
    cancel?: true,
  ): Promise<Claim | undefined>;
  function acquireOrEnqueue(sessionId: string, input?: HarnessStepInput, cancel?: true) {
    return casSessionRecord<Claim | undefined>(config.storage, sessionId, (existing) => {
      if (existing === undefined && input === undefined) return { kind: "done", result: undefined };
      assertOwnedActor(sessionId, existing);
      if (existing !== undefined && isSessionEnded(existing)) {
        return { kind: "done", result: { acquired: false, ended: true, record: existing } };
      }
      const ts = now();
      const current = existing ?? initialRecord(sessionId, ts);
      const id = deliveryIdOf(input);
      const active = isSessionLeaseActive(current, ts);
      const queued =
        id !== undefined && current.pendingInputs.some((pending) => deliveryIdOf(pending) === id);
      if ((id !== undefined && current.deliveredIds?.includes(id) === true) || (queued && active)) {
        return { kind: "done", result: { acquired: false, duplicate: true, record: current } };
      }
      const pendingInputs =
        input === undefined || queued ? current.pendingInputs : [...current.pendingInputs, input];
      if (active) {
        const requestCancel = cancel === true;
        if (input === undefined && (!requestCancel || current.cancelRequested === true)) {
          return { kind: "done", result: { acquired: false, record: current } };
        }
        const queued: SessionRecord = {
          ...current,
          cancelRequested: requestCancel ? true : current.cancelRequested,
          pendingInputs,
          updatedAt: ts,
        };
        return { kind: "write", record: queued, result: { acquired: false, record: queued } };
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
    });
  }

  function acquireForControl(sessionId: string): Promise<Claim> {
    return casSessionRecord<Claim>(config.storage, sessionId, (existing) => {
      assertOwnedActor(sessionId, existing);
      if (existing !== undefined && isSessionEnded(existing)) {
        return { kind: "done", result: { acquired: false, ended: true, record: existing } };
      }
      const ts = now();
      const current = existing ?? initialRecord(sessionId, ts);
      if (isSessionLeaseActive(current, ts)) {
        return { kind: "done", result: { acquired: false, record: current } };
      }
      const record: SessionRecord = {
        ...current,
        fence: current.fence + 1,
        leaseExpiresAt: ts + leaseMs,
        ownerId,
        updatedAt: ts,
      };
      return { kind: "write", record, result: { acquired: true, record } };
    });
  }

  const ownedBy = (latest: SessionRecord | undefined, fence: number): latest is SessionRecord =>
    latest !== undefined && latest.fence === fence && latest.ownerId === ownerId;

  const updateOwned = (
    sessionId: string,
    fence: number,
    update: (latest: SessionRecord) => SessionRecord | undefined,
  ) =>
    casSessionRecord(config.storage, sessionId, (latest) => {
      const record = ownedBy(latest, fence) ? update(latest) : undefined;
      return record === undefined
        ? { kind: "done", result: undefined }
        : { kind: "write", record, result: undefined };
    });

  function startHeartbeat(
    sessionId: string,
    fence: number,
    lost: AbortController,
    local: LocalSession,
    observeMailbox: (latest: SessionRecord) => void,
  ): () => Promise<void> {
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(
      () => {
        renewing = renewing
          .then(async () => {
            const slice = local.slice;
            const record = await casSessionRecord<SessionRecord | undefined>(
              config.storage,
              sessionId,
              (latest) => {
                if (!ownedBy(latest, fence)) return { kind: "done", result: undefined };
                const record = { ...latest, leaseExpiresAt: now() + leaseMs };
                return { kind: "write", record, result: record };
              },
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
    outcome?: Outcome,
  ): ActorDeliverResult => {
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

  const observe = async (
    sessionId: string,
    publication: SessionPublication,
    messages?: readonly ModelMessage[],
    context?: { readonly beforeView: SessionView },
  ) => {
    try {
      await config.onEvent?.(sessionId, publication, messages, context);
    } catch (error) {
      log.warn("a session observer failed", { error, sessionId });
    }
  };

  const missingDriver = (state: SessionRecord["state"]) =>
    (sessionView(storedProjection(state), state).turn.continuations ?? []).find(
      ({ kind }) => config.continuations?.some((driver) => driver.kind === kind) !== true,
    );

  async function driveClaimed(
    sessionId: string,
    { record: claim }: Claim,
    local: LocalSession,
    claimSignal?: AbortSignal,
  ): Promise<ActorDeliverResult> {
    const { fence } = claim;
    local.driving += 1;
    local.fence = fence;
    let driving = true;
    const leaseLost = new AbortController();
    const lostLease = () =>
      new Error(`Lost fenced actor lease for session "${sessionId}" at fence ${fence}.`);
    let record = claim;
    let drainedLineSeq = 0;
    let knownInputs: ReadonlySet<string | undefined>;
    const observeMailbox = (latest: SessionRecord) => {
      if (local.fence !== fence || local.slice === undefined) return;
      if (latest.cancelRequested === true) {
        local.cancelling = true;
        local.slice.abort();
      } else if (
        latest.pendingInputs.some(
          (input) => input.message !== undefined && !knownInputs.has(deliveryIdOf(input)),
        )
      ) {
        local.steering?.abort();
      }
    };
    const stopHeartbeat = startHeartbeat(sessionId, fence, leaseLost, local, observeMailbox);
    const drain = async (afterCommit = false) => {
      const committed = record;
      if (committed.nextLineSeq === undefined) return;
      try {
        if (config.lines !== undefined) await config.lines.drain(committed);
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
      if (afterCommit && committed.pendingLines?.length) {
        const stillOwned = await casSessionRecord(config.storage, sessionId, (latest) => {
          if (latest?.fence !== fence || latest.ownerId !== committed.ownerId) {
            return { kind: "done", result: false };
          }
          if (latest.nextLineSeq !== drainedLineSeq || !latest.pendingLines?.length) {
            return { kind: "done", result: true };
          }
          return {
            kind: "write",
            record: { ...latest, pendingLines: undefined },
            result: true,
          };
        }).catch(() => undefined);
        if (stillOwned === false && committed.ownerId === ownerId) throw lostLease();
      }
    };
    let taken: HarnessStepInput | undefined;
    let activeControl: ControlRequest | undefined;
    let written: string[] | undefined;
    let buffered: (readonly [SessionPublication, (readonly ModelMessage[])?])[] = [];
    let committing: Promise<void> = Promise.resolve();
    const takenIds = new Set<string>();
    const turnOf = new Map<string, string>();
    const settledOf = new Map<string, Outcome>();

    const commit = (
      snapshot: CoreSnapshot,
      runnable: boolean,
      wakeAt: number | undefined,
      turnSteps: SessionRecord["turnSteps"],
      cancelled?: true,
    ): Promise<void> => {
      const flushed = buffered;
      buffered = [];
      const events = flushed.map(([publication]) => eventsOf(publication));
      const projection = storedProjection(snapshot.session.state);
      const ended = projection.view.session.status === "ended";
      committing = committing.then(async () => {
        written = [];
        const previous = record;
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
        record = await casSessionRecord(config.storage, sessionId, (latest) => {
          if (!ownedBy(latest, fence)) throw lostLease();
          const ts = now();
          const pendingInputs = ended
            ? []
            : taken === undefined
              ? latest.pendingInputs
              : latest.pendingInputs.slice(1);
          const id = deliveryIdOf(taken);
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
          let nextLineSeq = latest.nextLineSeq;
          let pendingLines = latest.pendingLines?.filter(({ seq }) => seq >= drainedLineSeq);
          let linesClosed = latest.linesClosed;
          if (config.lines !== undefined || nextLineSeq !== undefined) {
            const first = nextLineSeq ?? baseLineSeq;
            const at = new Date(ts).toISOString();
            const staged = events
              .flatMap((publication) => linesOf(publication, at))
              .map((line, index) => ({
                seq: first + index,
                encoded: bytesToBase64(encodeLineBytes(line)),
              }));
            nextLineSeq = first + staged.length;
            if (staged.length > 0) pendingLines = [...(pendingLines ?? []), ...staged];
            if (ended) linesClosed = true;
          }
          const next: SessionRecord = {
            ...(latest.actorName !== undefined && { actorName: latest.actorName }),
            cancelRequested,
            compaction: snapshot.session.compaction,
            continuationToken: snapshot.session.continuationToken,
            deliveredIds:
              id === undefined
                ? latest.deliveredIds
                : [...(latest.deliveredIds ?? []), id].slice(-DELIVERED_ID_LIMIT),
            fence,
            hasRunnableWork: !ended && runnable ? true : undefined,
            historyChunkIds,
            leaseExpiresAt: leased ? ts + leaseMs : undefined,
            linesClosed,
            nextLineSeq,
            ownerId: leased ? ownerId : undefined,
            pendingInputs,
            pendingLines: pendingLines?.length ? pendingLines : undefined,
            retiredChunkIds: chunksOutside(latest.historyChunkIds, historyChunkIds),
            ...(latest.rootSessionId !== undefined && { rootSessionId: latest.rootSessionId }),
            schemaVersion: latest.schemaVersion,
            serializedContext: snapshot.serializedContext,
            sessionId,
            state: snapshot.session.state,
            turnSteps: ended ? undefined : turnSteps,
            updatedAt: ts,
            wakeAt: ended ? undefined : wakeAt,
          };
          return { kind: "write", record: next, result: next };
        });
        observeMailbox(record);
        taken = written = undefined;
        await drain(true).finally(() =>
          deleteHistoryChunks(
            config.storage,
            chunksOutside(previous.retiredChunkIds, record.historyChunkIds, record.retiredChunkIds),
          ).catch(() => undefined),
        );
        if (config.onEvent !== undefined && flushed.length > 0) {
          const context = { beforeView: storedProjection(previous.state).view };
          for (const [publication, messages] of flushed)
            await observe(sessionId, publication, messages, context);
        }
        const beforeReactJson = JSON.stringify(snapshot.serializedContext);
        const afterReact = await snapshot.react(events.flat()).catch((error: unknown) => {
          log.warn("the harness event handlers failed", { error, sessionId });
          return undefined;
        });
        if (afterReact !== undefined && JSON.stringify(afterReact) !== beforeReactJson) {
          const outcome = await casSessionRecord<"saved" | "stale">(
            config.storage,
            sessionId,
            (latest) =>
              latest !== undefined && latest.fence === fence
                ? {
                    kind: "write",
                    record: { ...latest, serializedContext: afterReact, updatedAt: now() },
                    result: "saved",
                  }
                : { kind: "done", result: "stale" },
          ).catch((error: unknown) => {
            log.warn("failed to persist harness event handler state", { error, fence, sessionId });
            return "failed" as const;
          });
          if (outcome === "saved") record = { ...record, serializedContext: afterReact };
          else if (outcome === "stale") {
            log.warn("dropped harness event handler state update after lease fence advanced", {
              fence,
              sessionId,
            });
          }
        }
      });
      return committing;
    };

    const settle = (exit: StepOutcome, final: boolean) => {
      const projection = storedProjection(record.state);
      const active = activeTurnIdOf(projection);
      const working = exit.kind === "continue" || record.pendingInputs.length > 0;
      for (const id of takenIds) {
        if (!local.waiters.has(id)) continue;
        const turnId = projection.view.deliveries[id]?.turnId ?? turnOf.get(id);
        const pending = record.pendingInputs.some((input) => deliveryIdOf(input) === id);
        const settled =
          turnId === undefined || turnId === active ? undefined : settledOf.get(turnId);
        if (!final && (pending || (settled === undefined && working))) continue;
        const result = report(record, pending, { ...settled, deliveryId: id, exit });
        for (const waiter of takeWaiters(local, id)) waiter.resolve(result);
      }
    };

    try {
      await drain();
      let session = await hydrateHarnessSession(config.storage, record);
      const missing = missingDriver(session.state);
      if (missing !== undefined) {
        throw new Error(
          `Session "${sessionId}" has a pending durable call "${missing.callId}" of kind "${missing.kind}", but this runtime registers no continuation driver for it. Wake the session from a runtime that registers that driver.`,
        );
      }
      let { serializedContext } = record;
      let settledTurn: SettledTurn | undefined;

      while (true) {
        activeControl = local.controls.shift();
        const turnId = activeTurnIdOf(storedProjection(session.state));
        const counted = record.turnSteps;
        const steps = counted !== undefined && counted.turnId === turnId ? counted.steps : 0;
        if (activeControl !== undefined && activeControl.control !== "compact") {
          local.cancelling = false;
        }
        const stop: CoreStop | undefined =
          activeControl !== undefined
            ? undefined
            : local.cancelling || record.cancelRequested === true
              ? "cancel"
              : turnId !== undefined && record.hasRunnableWork === true && steps >= maxStepsPerTurn
                ? {
                    code: "TURN_STEP_LIMIT",
                    message: `The turn ran ${steps} steps without settling.`,
                  }
                : undefined;
        taken =
          activeControl === undefined && stop === undefined ? record.pendingInputs[0] : undefined;
        const takenId = deliveryIdOf(taken);
        if (takenId !== undefined) takenIds.add(takenId);
        knownInputs = new Set(record.pendingInputs.map(deliveryIdOf));
        local.slice = new AbortController();
        local.steering = new AbortController();
        const signals = [
          local.slice.signal,
          leaseLost.signal,
          claimSignal,
          activeControl?.signal,
          ...[...local.waiters].flatMap(([id, waiters]) =>
            id === takenId || (turnId !== undefined && turnOf.get(id) === turnId)
              ? [...waiters].map((waiter) => waiter.signal)
              : [],
          ),
        ].filter((signal) => signal !== undefined);

        let sliceOpen = true;
        const slice = await runCoreStep({
          abortSignal: AbortSignal.any(signals),
          agent: config.agent,
          capabilities: config.capabilities,
          checkpoint: async (snapshot) => {
            if (sliceOpen) await commit(snapshot, true, undefined, record.turnSteps);
          },
          continuations: config.continuations,
          control: activeControl?.control,
          externalUsage: config.externalUsage,
          hostPorts: config.hostPorts,
          input: taken,
          maxSteps: maxStepsPerSlice,
          now,
          onEvent: (publication, messages) => {
            if (!sliceOpen) return;
            if (Array.isArray(publication)) return void buffered.push([publication, messages]);
            config.lines?.emitProgress(sessionId, eventsOf(publication));
            return observe(sessionId, publication, messages);
          },
          resolveModel: config.resolveModel,
          serializedContext,
          session,
          steeringSignal: local.steering.signal,
          stop,
          tools: config.tools,
        }).finally(() => (sliceOpen = false));
        local.slice = local.steering = undefined;
        if (stop === "cancel" || slice.cancelled === true) local.cancelling = false;

        const after = storedProjection(slice.session.state);
        const afterTurnId = activeTurnIdOf(after);
        const latestTurnId = after.view.session.latestTurnId;
        const takenTurnId =
          takenId === undefined
            ? undefined
            : (after.view.deliveries[takenId]?.turnId ?? afterTurnId ?? latestTurnId);
        if (takenTurnId !== undefined) turnOf.set(takenId!, takenTurnId);
        await commit(
          slice,
          slice.outcome.kind === "continue",
          slice.outcome.kind === "waiting" ? slice.outcome.wakeAt : undefined,
          afterTurnId === undefined
            ? undefined
            : { steps: (afterTurnId === turnId ? steps : 0) + slice.stepsRun, turnId: afterTurnId },
          slice.cancelled,
        );
        session = slice.session;
        serializedContext = record.serializedContext;
        const completedControl = activeControl;
        activeControl = undefined;
        if (completedControl !== undefined) {
          completedControl.resolve(report(record, false, { exit: slice.outcome }));
        }
        const turn = slice.outcome.kind === "settled" ? slice.outcome.turn : undefined;
        settledTurn = turn ?? settledTurn;
        if (
          latestTurnId !== undefined &&
          latestTurnId !== afterTurnId &&
          !settledOf.has(latestTurnId)
        )
          settledOf.set(latestTurnId, {
            cancelled: slice.cancelled,
            settledTurn: turn,
          });
        const ended = after.view.session.status === "ended";
        const released = record.ownerId !== ownerId;
        settle(slice.outcome, released);
        if (ended) {
          const endedExit: StepOutcome =
            slice.outcome.kind === "ended" ? slice.outcome : { kind: "ended", output: undefined };
          for (const pending of local.controls.splice(0)) {
            pending.resolve(report(record, false, { exit: endedExit }));
          }
          for (const [id, waiters] of local.waiters) {
            const result = report(record, false, { deliveryId: id, exit: endedExit });
            for (const waiter of waiters) waiter.resolve(result);
          }
          local.waiters.clear();
        }
        if (released) {
          return report(record, false, {
            cancelled: slice.cancelled,
            exit: slice.outcome,
            settledTurn,
          });
        }
      }
    } catch (error) {
      local.driving -= 1;
      driving = false;
      if (local.driving === 0) local.slice = local.steering = undefined;
      if (activeControl !== undefined) {
        const failed = activeControl;
        activeControl = undefined;
        failed.reject(error);
      }
      for (const pending of local.controls.splice(0)) pending.reject(error);
      for (const [id, waiters] of local.waiters) {
        for (const waiter of waiters) {
          if (waiter.fence !== fence) continue;
          waiters.delete(waiter);
          if (takenIds.has(id) || takenIds.size === 0) waiter.reject(error);
          else waiter.resolve(report(record, true, { deliveryId: id }));
        }
        if (waiters.size === 0) local.waiters.delete(id);
      }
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
      const dropTaken = staged === undefined && taken !== undefined;
      await updateOwned(sessionId, fence, (latest) => ({
        ...latest,
        leaseExpiresAt: undefined,
        ownerId: undefined,
        pendingInputs: dropTaken ? latest.pendingInputs.slice(1) : latest.pendingInputs,
        updatedAt: now(),
      })).catch(() => undefined);
      throw error;
    } finally {
      await stopHeartbeat();
      if (driving) local.driving -= 1;
      if (local.driving === 0 && local.controls.length > 0) {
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
              return driveClaimed(sessionId, next, local).catch(() => undefined);
            }
            const res = reportUnacquired(next);
            finish((pending) => pending.resolve(res));
          },
          (err) => finish((pending) => pending.reject(err)),
        );
      } else {
        forget(sessionId, local);
      }
    }
  }

  const reportUnacquired = (claim: { readonly record: SessionRecord; readonly ended?: true }) =>
    report(
      claim.record,
      false,
      claim.ended === true ? { exit: { kind: "ended", output: undefined } } : undefined,
    );

  async function readRecord(sessionId: string): Promise<SessionRecord | undefined> {
    const entry = await config.storage.get(sessionStorageKey(sessionId));
    return entry === undefined ? undefined : parseSessionRecord(entry.value);
  }

  function runControl(
    sessionId: string,
    control: CoreControl,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult> {
    return claimed(sessionId, async (local) => {
      const enqueue = (): Promise<ActorDeliverResult> =>
        new Promise<ActorDeliverResult>((resolve, reject) => {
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
      driveClaimed(sessionId, claim, local).catch(() => undefined);
      return await pending;
    });
  }

  return {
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
        return await driveClaimed(sessionId, claim, local);
      }),

    clear: (sessionId) => runControl(sessionId, "clear"),

    compact: (sessionId, options) => runControl(sessionId, "compact", options),

    deliver: (sessionId, input, options) =>
      claimed(sessionId, async (local) => {
        const deliveryId = deliveryIdOf(input) ?? `d_${crypto.randomUUID()}`;
        const addressed: HarnessStepInput =
          deliveryIdOf(input) === undefined
            ? { ...input, deliveries: [{ deliveryId, parts: textPartsOf(input.message) }] }
            : input;
        let waiter!: Waiter;
        const outcome = new Promise<ActorDeliverResult>((resolve, reject) => {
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
        const claim = await acquireOrEnqueue(sessionId, addressed).catch((error: unknown) => {
          leave();
          throw error;
        });
        if (claim.acquired) {
          waiter.fence = claim.record.fence;
          driveClaimed(sessionId, claim, local).catch((error: unknown) => {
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
        } else {
          waiter.fence = claim.record.fence;
          if (input.message !== undefined) local.steering?.abort();
        }
        return await outcome.catch((error: unknown) => {
          if (error instanceof Error && !("deliveryId" in error)) {
            Object.assign(error, { deliveryId });
          }
          throw error;
        });
      }),

    end: (sessionId, reason) => runControl(sessionId, { kind: "end", reason }),

    getRecord: readRecord,

    async scanDueAlarms(at = now()) {
      const due: string[] = [];
      for (const key of await config.storage.list(SESSION_KEY_PREFIX)) {
        try {
          const entry = await config.storage.get(key);
          if (entry === undefined) continue;
          const record = parseSessionRecord(entry.value);
          if (!isSessionEnded(record) && isSessionDue(record, at)) due.push(record.sessionId);
        } catch (error) {
          log.warn("skipped an unreadable session record while scanning alarms", { error, key });
        }
      }
      return due;
    },

    wake: (sessionId, options) =>
      claimed(sessionId, async (local) => {
        const claim = await acquireOrEnqueue(sessionId);
        if (claim?.acquired !== true) return undefined;
        return await driveClaimed(sessionId, claim, local, options?.abortSignal);
      }),
  };
}
