import { mergeCoreHost } from "#context/core-host.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreActorRuntime, type CoreActorRuntime } from "#embed/core-actor.js";
import { defaultBackgroundTasksPort } from "#execution/core/background-tasks.js";
import {
  SUBAGENT_SESSION_MARKER,
  type BackgroundChildSettlement,
} from "#execution/core/sessions-port.js";
import { renderTaskResults } from "#execution/tasks/render.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { BackgroundTasksPort, SessionStateMap } from "#harness/types.js";
import { patchStoredChild, readChildSessionsState } from "#hosts/fenced/child-sessions.js";
import {
  createActorLineStore,
  storedLineCount,
  streamStoredEvents,
  streamStoredLines,
  type ActorLineStore,
} from "#hosts/fenced/session-lines.js";
import { activeAlsContext } from "#context/container.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { createImportedHistoryMessages } from "#harness/messages.js";
import {
  activeTurnOf,
  casSessionRecord,
  createInitialSessionRecord,
  parseSessionRecord,
  saveHistoryChunks,
  scanAlarmIndex,
  sessionStorageKey,
  splitSessionContext,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore, type PlatformBlobStore } from "#hosts/storage/blobs.js";
import { encryptedBlobStore, encryptedStorage } from "#hosts/storage/encryption.js";
import type { PlatformPubSub } from "#hosts/storage/postgres-pubsub.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionStreamOptions } from "#shared/session.js";
import { createKvRuntimeBlobBackend } from "./attachments.js";
import { toCoreAgentInput } from "./blueprint.js";
import { createIndexedDbStorage } from "./indexeddb-storage.js";
import {
  isCompiledTaskSubagentAgent,
  registerSessionStrategy,
  type RuntimeBackend,
  type StrategyInit,
} from "./internal.js";
import {
  agentIdentity,
  createAgentRuntimeCache,
  createInflightTracker,
  createStrategySessionHandle,
  deliverRuntimeAuthorizationCallback,
  deliverRuntimeStepInput,
  hasRuntimePendingSignIn,
} from "./strategy-shared.js";
import type {
  IndexedDbStrategyOptions,
  KvEncryptionConfig,
  RuntimeAgentInput,
  SessionStrategy,
} from "./types.js";

export interface OwnerLivenessHandle {
  readonly ownerId: string;
  readonly isOwnerAlive: (ownerId: string) => Promise<boolean> | boolean;
  readonly close?: () => Promise<void> | void;
}

export interface StorageStrategyOptions {
  readonly blobs?: PlatformBlobStore;
  readonly createOwnerLiveness?: () => OwnerLivenessHandle | undefined;
  readonly createPubSub?: () => PlatformPubSub | undefined;
  readonly encryption?: KvEncryptionConfig;
  readonly handoverReserveMs?: number;
  readonly leaseMs?: number;
  readonly maxDurationMs?: number;
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  readonly shutdownSignal?: AbortSignal;
  readonly wrapStorage?: (storage: SessionStorage, blobs: PlatformBlobStore) => SessionStorage;
  readonly handleQueueRequest?: (
    request: Request,
    controls: {
      readonly wake: (sessionId: string) => Promise<void>;
      readonly wakeDueSessions: () => Promise<readonly string[]>;
    },
  ) => Promise<Response>;
  readonly onClose?: () => Promise<void> | void;
}

function validateKvEncryption(
  encryption: KvEncryptionConfig | undefined,
): KvEncryptionConfig | undefined {
  if (encryption === undefined) return undefined;
  if (
    typeof encryption !== "object" ||
    encryption === null ||
    encryption.key == null ||
    "getKey" in encryption ||
    "required" in encryption
  ) {
    throw new Error(
      "KV storage encryption requires { key } with a static 32-byte key or HKDF CryptoKey. Only vercel() accepts getKey.",
    );
  }
  return encryption;
}

function wrapEncryptedBlobs(
  blobs: PlatformBlobStore | undefined,
  encryption: KvEncryptionConfig | undefined,
): PlatformBlobStore | undefined {
  if (blobs === undefined || encryption?.key === undefined) return blobs;
  return encryptedBlobStore(blobs, { secret: encryption.key });
}

function wrapEncrypted(
  storage: SessionStorage,
  encryption: KvEncryptionConfig | undefined,
): SessionStorage {
  return encryption === undefined ? storage : encryptedStorage(storage, { secret: encryption.key });
}

function createCompiledBackgroundTasksPort(
  liveTasks: ReadonlyMap<string, ReadonlyMap<string, number>>,
): BackgroundTasksPort {
  return {
    ...defaultBackgroundTasksPort,
    workingTaskIds: (session) => {
      const s = session as { readonly sessionId?: string; readonly state?: SessionStateMap };
      const live = s.sessionId !== undefined ? liveTasks.get(s.sessionId) : undefined;
      const children =
        live === undefined || live.size === 0
          ? []
          : Object.entries(readChildSessionsState(s.state))
              .filter(
                ([name, rec]) =>
                  rec.onSettle === "deliver" &&
                  !rec.closed &&
                  !rec.collected &&
                  (live.get(name) ?? 0) > 0,
              )
              .map(([name]) => name);
      return [...defaultBackgroundTasksPort.workingTaskIds(session), ...children];
    },
  };
}

async function buildActorRuntime(
  agentInput: RuntimeAgentInput,
  storage: SessionStorage,
  lines: ActorLineStore,
  init: StrategyInit,
  options: StorageStrategyOptions,
  liveness?: OwnerLivenessHandle,
  onBackgroundSettled?: (parentSessionId: string, event: BackgroundChildSettlement) => void,
  trackBackgroundWork?: (parentSessionId: string, name: string, work: Promise<unknown>) => void,
  compiledBackgroundTasksPort?: BackgroundTasksPort,
): Promise<CoreActorRuntime> {
  const coreInput = await (init.toCoreAgent ?? toCoreAgentInput)(agentInput);
  const compiledTasks = isCompiledTaskSubagentAgent(coreInput);
  const hostPorts =
    compiledTasks && compiledBackgroundTasksPort !== undefined
      ? mergeCoreHost(init.hostPorts ?? {}, {
          host: { backgroundTasks: compiledBackgroundTasksPort },
        })
      : init.hostPorts;
  return createCoreActorRuntime(coreInput, {
    capabilities: init.capabilities,
    ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
    createAgent: createCoreAgent,
    handoverReserveMs: options.handoverReserveMs,
    hostPorts,
    isOwnerAlive: liveness?.isOwnerAlive,
    leaseMs: options.leaseMs,
    lines,
    maxDurationMs: options.maxDurationMs,
    now: init.now,
    ...(onBackgroundSettled !== undefined && compiledTasks && { onBackgroundSettled }),
    onHandover: options.onHandover,
    ownerId: liveness?.ownerId,
    resolveModel: init.resolveModel,
    shutdownSignal: options.shutdownSignal,
    storage,
    ...(trackBackgroundWork !== undefined && compiledTasks && { trackBackgroundWork }),
  });
}

export function createStorageStrategy(
  kind: string,
  openStorage: () => SessionStorage,
  options: StorageStrategyOptions = {},
): SessionStrategy {
  const encryption = validateKvEncryption(options.encryption);
  return registerSessionStrategy({
    createBackend(init: StrategyInit): RuntimeBackend {
      const encrypted = wrapEncrypted(openStorage(), encryption);
      const blobStore =
        wrapEncryptedBlobs(options.blobs, encryption) ?? createChunkedKvBlobStore(encrypted);
      const storage = options.wrapStorage ? options.wrapStorage(encrypted, blobStore) : encrypted;
      const blobBackend = createKvRuntimeBlobBackend(encrypted, blobStore);
      const inflight = createInflightTracker();
      const liveness = options.createOwnerLiveness?.();
      const pubsub = options.createPubSub?.();
      const lines = createActorLineStore(storage);
      const subscribeSession = pubsub?.subscribe.bind(pubsub);
      const pendingOutOfBandData = new Map<string, Uint8Array[]>();
      const writeOutOfBandData = async (sessionId: string, bytes: Uint8Array): Promise<boolean> => {
        const als = activeAlsContext();
        if (als?.get(LiveStepScopeKey)?.store.view().projection.view.session.status === "ended") {
          return false;
        }
        type OutOfBandOutcome =
          | { readonly kind: "closed" }
          | { readonly kind: "defer" }
          | { readonly kind: "written"; readonly record: SessionRecord };
        const outcome = await casSessionRecord<OutOfBandOutcome>(storage, sessionId, (rec) => {
          if (!rec || (rec.nextLineSeq ?? 0) === 0) {
            return { kind: "done", result: { kind: "defer" } };
          }
          if (rec.linesClosed === true) {
            return { kind: "done", result: { kind: "closed" } };
          }
          const seq = rec.nextLineSeq!;
          const nextRec = {
            ...rec,
            nextLineSeq: seq + 1,
            pendingLines: [...(rec.pendingLines ?? []), { encoded: bytesToBase64(bytes), seq }],
          };
          return {
            kind: "write",
            record: nextRec,
            result: { kind: "written", record: nextRec },
          };
        });
        if (outcome.kind === "closed") return false;
        if (outcome.kind === "defer") {
          const bucket = pendingOutOfBandData.get(sessionId) ?? [];
          bucket.push(bytes);
          pendingOutOfBandData.set(sessionId, bucket);
          return true;
        }
        await actorLines.drain(outcome.record);
        return true;
      };
      const actorLines: ActorLineStore = {
        ...lines,
        async drain(record, progress) {
          try {
            await lines.drain(record, progress);
          } finally {
            if (pubsub !== undefined && (record.pendingLines?.length || record.linesClosed)) {
              inflight.track(pubsub.publish(record.sessionId));
            }
          }
          if ((record.nextLineSeq ?? 0) > 0 && record.linesClosed !== true) {
            const queued = pendingOutOfBandData.get(record.sessionId);
            if (queued !== undefined && queued.length > 0) {
              pendingOutOfBandData.delete(record.sessionId);
              for (const item of queued) {
                await writeOutOfBandData(record.sessionId, item);
              }
            }
          } else if (record.linesClosed === true) {
            pendingOutOfBandData.delete(record.sessionId);
          }
        },
      };
      const rootOf = (sessionId: string) => sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;

      const liveBackgroundTasks = new Map<string, Map<string, number>>();
      const compiledBackgroundTasksPort = createCompiledBackgroundTasksPort(liveBackgroundTasks);
      const incLiveBackground = (parentSessionId: string, name: string) => {
        let bucket = liveBackgroundTasks.get(parentSessionId);
        if (!bucket) {
          bucket = new Map();
          liveBackgroundTasks.set(parentSessionId, bucket);
        }
        bucket.set(name, (bucket.get(name) ?? 0) + 1);
      };
      const decLiveBackground = (parentSessionId: string, name: string) => {
        const bucket = liveBackgroundTasks.get(parentSessionId);
        if (!bucket) return;
        const next = (bucket.get(name) ?? 0) - 1;
        if (next <= 0) bucket.delete(name);
        else bucket.set(name, next);
        if (bucket.size === 0) liveBackgroundTasks.delete(parentSessionId);
      };

      const onBackgroundSettled = (parentSessionId: string, ev: BackgroundChildSettlement) => {
        incLiveBackground(parentSessionId, ev.name);
        inflight.track(
          (async () => {
            try {
              const rt = await cache.runtimeFor(parentSessionId);
              await new Promise((r) => setTimeout(r, 0));
              for (let i = 0; i < 60; i += 1) {
                const rec = await rt.getRecord(parentSessionId);
                if (!rec || storedProjection(rec.state).view.session.status === "ended") return;
                const entry = readChildSessionsState(rec.state)[ev.name];
                if (
                  entry !== undefined &&
                  (entry.collected || entry.closed || (entry.seq ?? 0) > ev.seq)
                )
                  return;
                if (rec.ownerId === undefined && entry !== undefined) break;
                await new Promise((r) => setTimeout(r, 15));
              }
              const rec = await rt.getRecord(parentSessionId);
              if (!rec || storedProjection(rec.state).view.session.status === "ended") return;
              const entry = readChildSessionsState(rec.state)[ev.name];
              if (!entry || entry.collected || entry.closed || (entry.seq ?? 0) !== ev.seq) return;
              await patchStoredChild(storage, parentSessionId, ev.name, (c) => ({
                ...(c ?? entry),
                collected: true,
              }));
              try {
                await rt.deliver(parentSessionId, {
                  deliveries: [{ deliveryId: `task-result:${ev.name}:${ev.seq}`, parts: [] }],
                  message: renderTaskResults([
                    { body: ev.body, status: ev.status, taskId: ev.name, tool: ev.target },
                  ]),
                  turnPolicy: activeTurnOf(rec.state) !== undefined ? "steer" : "queue",
                  typedAnswers: false,
                });
              } catch {
                await patchStoredChild(storage, parentSessionId, ev.name, (c) => {
                  const cur = c ?? entry;
                  if ((cur.seq ?? 0) !== ev.seq) return cur;
                  const { collected: _dropped, ...rest } = cur;
                  return rest;
                }).catch(() => undefined);
              }
            } finally {
              decLiveBackground(parentSessionId, ev.name);
            }
          })().catch(() => undefined),
        );
      };

      const trackBackgroundWork = (
        parentSessionId: string,
        name: string,
        work: Promise<unknown>,
      ) => {
        incLiveBackground(parentSessionId, name);
        inflight.track(
          work.finally(() => {
            decLiveBackground(parentSessionId, name);
          }),
        );
      };

      const cache = createAgentRuntimeCache(init, rootOf, (resolved) =>
        buildActorRuntime(
          resolved,
          storage,
          actorLines,
          init,
          options,
          liveness,
          onBackgroundSettled,
          trackBackgroundWork,
          compiledBackgroundTasksPort,
        ),
      );

      const streamEventsFor = (
        sessionId: string,
        streamOptions?: SessionStreamOptions,
      ): AsyncIterable<SessionStreamEvent> =>
        streamStoredEvents(lines, sessionId, streamOptions, subscribeSession);

      const sessionHandle = (sessionId: string) =>
        createStrategySessionHandle({
          afterCancel: (rt, id) => rt.stopTasks(id),
          afterEnd: (id) => cache.forget(id),
          beforeEnd: (rt, id) => rt.stopTasks(id),
          fallbackStartIndex: (id) => storedLineCount(storage, id),
          openStream: streamEventsFor,
          runtimeFor: cache.runtimeFor,
          sessionId,
          startIndexForControl: (id) => storedLineCount(storage, id),
          track: inflight.track,
        });

      const wakeDueSessions = async () => {
        const due = await scanAlarmIndex(
          storage,
          init.now(),
          (record) =>
            record.state !== undefined &&
            storedProjection(record.state).view.session.status === "ended",
          undefined,
          liveness?.isOwnerAlive,
        );
        const roots = [...new Set(due.map(rootOf))];
        const woken: string[] = [];
        for (const id of roots) {
          try {
            const rt = await cache.runtimeFor(id);
            await rt.wake(id);
            woken.push(id);
          } catch {
            continue;
          }
        }
        return woken;
      };

      const readRecord = async (sid: string) => {
        const entry = await storage.get(sessionStorageKey(sid));
        return entry === undefined ? undefined : parseSessionRecord(entry.value);
      };

      return {
        blobs: blobBackend,
        ...(init.channels !== undefined && { channels: init.channels }),
        ...(init.schedules !== undefined && { schedules: init.schedules }),
        async close() {
          await inflight.allSettled();
          cache.clear();
          await liveness?.close?.();
          await pubsub?.close?.();
          await options.onClose?.();
          await storage.close?.();
        },
        deliverAuthorizationCallback: (sessionId, callback, deliverOptions) =>
          deliverRuntimeAuthorizationCallback({
            callback,
            deliverOptions,
            runtimeFor: cache.runtimeFor,
            sessionId,
            track: inflight.track,
          }),
        deliverStepInput: (sessionId, stepInput) =>
          deliverRuntimeStepInput({
            input: stepInput,
            runtimeFor: cache.runtimeFor,
            sessionId,
            streamEvents: streamEventsFor,
            track: inflight.track,
          }),
        invalidateAgents: () => cache.clear(),
        whenIdle: async () => {
          await inflight.allSettled();
        },
        async runControl(sessionId, control) {
          const rt = await cache.runtimeFor(sessionId);
          if (typeof control === "object" && control.kind === "cancel") {
            let matched = false;
            await rt.cancel(sessionId, {
              onMatch: () => void (matched = true),
              ...(control.turnId !== undefined && { turnId: control.turnId }),
            });
            if (matched) await rt.stopTasks(sessionId);
            else if (control.deliveryId)
              await rt.runControl?.(sessionId, {
                deliveryId: control.deliveryId,
                kind: "ignore-cancel",
                ...(control.principal && { principal: control.principal }),
              });
            return;
          }
          const ending = typeof control === "object" && control.kind === "end";
          if (ending) await rt.stopTasks(sessionId);
          await rt.runControl?.(sessionId, control);
          if (ending) cache.forget(sessionId);
        },
        readRecord,
        async seedHistory(sessionId, history, channel, serializedContext) {
          if ((await storage.get(sessionStorageKey(sessionId))) !== undefined) {
            return false;
          }
          const imported = history.length > 0 ? createImportedHistoryMessages(history) : [];
          const historyChunkIds =
            imported.length > 0 ? await saveHistoryChunks(storage, sessionId, imported, []) : [];
          const seededContext = splitSessionContext(serializedContext);
          return await casSessionRecord(storage, sessionId, (existing) =>
            existing !== undefined
              ? { kind: "done", result: false }
              : {
                  kind: "write",
                  record: {
                    ...createInitialSessionRecord(sessionId, init.now()),
                    ...seededContext,
                    ...(channel !== undefined && { channel }),
                    historyChunkIds,
                  },
                  result: true,
                },
          );
        },
        ...(options.handleQueueRequest !== undefined && {
          handleQueueRequest: (request: Request) =>
            options.handleQueueRequest!(request, {
              wake: (id) => sessionHandle(id).wake(),
              wakeDueSessions,
            }),
        }),
        emitData: writeOutOfBandData,
        hasPendingSignIn: (sessionId, connectionName, attemptId) =>
          hasRuntimePendingSignIn({
            attemptId,
            connectionName,
            readRecord,
            runtimeFor: cache.runtimeFor,
            sessionId,
          }),
        async info() {
          return agentIdentity(init.agent);
        },
        async patchSerializedContext(sessionId, patch) {
          await casSessionRecord<void>(storage, sessionId, (rec) => {
            if (!rec) return { kind: "done", result: undefined };
            const nextCtx: Record<string, unknown> = { ...rec.userState };
            for (const [key, value] of Object.entries(patch)) {
              if (value === undefined) delete nextCtx[key];
              else nextCtx[key] = value;
            }
            return {
              kind: "write",
              record: {
                ...rec,
                userState: Object.keys(nextCtx).length > 0 ? nextCtx : undefined,
              },
              result: undefined,
            };
          });
        },
        async prewarm(sessionId) {
          await cache.runtimeFor(sessionId);
          return { sessionId };
        },
        readStream: streamEventsFor,
        session: sessionHandle,
        streamLines: (sessionId, streamOptions) =>
          streamStoredLines(lines, sessionId, streamOptions, subscribeSession),
        wakeDueSessions,
      };
    },
    kind,
  });
}

/** Optional real-time pub/sub adapter for waking live streams across replicas in `kv()`. */
export interface SessionPubSub {
  /** Broadcasts that new lines or state updates were committed for `sessionId`. */
  publish(sessionId: string): Promise<void> | void;
  /** Subscribes to updates for `sessionId` and returns an unsubscribe callback. */
  subscribe(sessionId: string, onNotify: () => void): () => void;
  /** Optional cleanup hook invoked when `agent.close()` runs. */
  close?(): Promise<void> | void;
}

/** Options accepted by `kv()` when adapting a custom {@link SessionStorage} backend. */
export interface CustomStorageStrategyOptions {
  /** Optional external blob store for spilled large values and binary attachments. */
  readonly blobs?: PlatformBlobStore;
  /** Optional encryption wrapper applied to stored KV rows and spilled blobs. */
  readonly encryption?: KvEncryptionConfig;
  /** Milliseconds reserved before `maxDurationMs` for checkpointing and lease handover. */
  readonly handoverReserveMs?: number;
  /** Actor lease duration in milliseconds. Defaults to `30_000`. */
  readonly leaseMs?: number;
  /** Optional soft execution budget in milliseconds before proactive handover. */
  readonly maxDurationMs?: number;
  /** Optional UTF-8 byte threshold above which KV values automatically spill into `blobs` (or chunked KV). */
  readonly maxValueBytes?: number;
  /** Optional hook invoked after a proactive handover checkpoint releases the session lease. */
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  /** Optional real-time pub/sub adapter to notify other replicas of new session lines. */
  readonly pubsub?: SessionPubSub;
  /** Optional platform shutdown signal (for example `SIGTERM`) triggering proactive handover. */
  readonly shutdownSignal?: AbortSignal;
}

/**
 * Custom KV+CAS storage strategy wrapping any {@link SessionStorage} implementation.
 *
 * Validate your adapter against {@link verifySessionStorage} before production use.
 */
export function storage(
  adapter: SessionStorage,
  options: CustomStorageStrategyOptions = {},
): SessionStrategy {
  const thresholdBytes = options.maxValueBytes;
  if (thresholdBytes !== undefined && (!Number.isFinite(thresholdBytes) || thresholdBytes <= 0)) {
    throw new RangeError(
      `kv({ maxValueBytes }) must be a positive finite number (received ${String(thresholdBytes)}).`,
    );
  }
  return createStorageStrategy("storage", () => adapter, {
    blobs: options.blobs,
    ...(options.pubsub !== undefined && {
      createPubSub: () => ({
        ...(options.pubsub!.close !== undefined && {
          close: async () => {
            await options.pubsub!.close!();
          },
        }),
        publish: async (sessionId) => {
          await options.pubsub!.publish(sessionId);
        },
        subscribe: (sessionId, onNotify) => options.pubsub!.subscribe(sessionId, onNotify),
      }),
    }),
    encryption: options.encryption,
    handoverReserveMs: options.handoverReserveMs,
    leaseMs: options.leaseMs,
    maxDurationMs: options.maxDurationMs,
    onHandover: options.onHandover,
    shutdownSignal: options.shutdownSignal,
    ...(thresholdBytes !== undefined && {
      wrapStorage: (inner, blobStore) =>
        createBlobSpillStorage(inner, blobStore, { thresholdBytes }),
    }),
  });
}

/**
 * In-memory session strategy for tests, prototypes, and ephemeral agents.
 */
export function memory(): SessionStrategy {
  return createStorageStrategy("memory", () => createMemoryStorage());
}

interface BroadcastChannelLike {
  onmessage: ((event: { readonly data?: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike;

function createBroadcastChannelPubSub(databaseName: string): PlatformPubSub | undefined {
  const Ctor = (globalThis as { readonly BroadcastChannel?: BroadcastChannelCtor })
    .BroadcastChannel;
  if (typeof Ctor !== "function") return undefined;
  let channel: BroadcastChannelLike;
  try {
    channel = new Ctor(`eve:idb:${databaseName}`);
  } catch {
    return undefined;
  }
  const listeners = new Map<string, Set<() => void>>();
  channel.onmessage = (event) => {
    const sessionId = typeof event.data === "string" ? event.data : undefined;
    if (sessionId === undefined) return;
    const set = listeners.get(sessionId);
    if (set === undefined) return;
    for (const listener of Array.from(set)) listener();
  };
  return {
    async close() {
      listeners.clear();
      channel.onmessage = null;
      channel.close();
    },
    async publish(sessionId) {
      try {
        channel.postMessage(sessionId);
      } catch {}
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(onNotify);
      return () => {
        const current = listeners.get(sessionId);
        current?.delete(onNotify);
        if (current?.size === 0) listeners.delete(sessionId);
      };
    },
  };
}

interface WebLockManagerLike {
  request<T>(
    name: string,
    options: { readonly ifAvailable?: boolean; readonly mode?: "exclusive" | "shared" },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

const INDEXED_DB_FALLBACK_LEASE_MS = 5_000;
const INDEXED_DB_LOCKED_LEASE_MS = 30_000;

function hasWebLocks(): boolean {
  const locks = (globalThis as { readonly navigator?: { readonly locks?: WebLockManagerLike } })
    .navigator?.locks;
  return typeof locks?.request === "function";
}

function createWebLocksOwnerLiveness(databaseName: string): OwnerLivenessHandle | undefined {
  const locks = (globalThis as { readonly navigator?: { readonly locks?: WebLockManagerLike } })
    .navigator?.locks;
  if (locks === undefined || typeof locks.request !== "function") return undefined;
  const ownerId = `tab:${crypto.randomUUID()}`;
  const lockPrefix = `eve:idb-owner:${databaseName}:`;
  let releaseLock: (() => void) | undefined;
  let released = false;
  try {
    void locks
      .request(
        `${lockPrefix}${ownerId}`,
        { mode: "exclusive" },
        () =>
          new Promise<void>((resolve) => {
            if (released) {
              resolve();
            } else {
              releaseLock = resolve;
            }
          }),
      )
      .catch(() => undefined);
  } catch {
    return undefined;
  }
  return {
    close() {
      released = true;
      releaseLock?.();
      releaseLock = undefined;
    },
    async isOwnerAlive(candidateOwnerId: string): Promise<boolean> {
      if (candidateOwnerId === ownerId) return !released;
      if (!candidateOwnerId.startsWith("tab:")) return true;
      try {
        return await locks.request(
          `${lockPrefix}${candidateOwnerId}`,
          { ifAvailable: true, mode: "exclusive" },
          (lock) => lock === null,
        );
      } catch {
        return true;
      }
    },
    ownerId,
  };
}

/**
 * Browser-local IndexedDB session strategy that persists turns, approvals, questions,
 * and subagent state across page reloads with zero server backend.
 */
export function indexedDb(nameOrOptions?: string | IndexedDbStrategyOptions): SessionStrategy {
  const opts: IndexedDbStrategyOptions =
    typeof nameOrOptions === "string" ? { databaseName: nameOrOptions } : (nameOrOptions ?? {});
  const databaseName = opts.databaseName ?? "eve-sessions";
  return createStorageStrategy("indexeddb", () => createIndexedDbStorage(databaseName), {
    createOwnerLiveness: () => createWebLocksOwnerLiveness(databaseName),
    createPubSub: () => createBroadcastChannelPubSub(databaseName),
    encryption: opts.encryption,
    leaseMs:
      opts.leaseMs ?? (hasWebLocks() ? INDEXED_DB_LOCKED_LEASE_MS : INDEXED_DB_FALLBACK_LEASE_MS),
  });
}
