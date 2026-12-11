import { composeModelResolver } from "#embed/core-agent.js";
import {
  createCoreActorRuntime,
  SUBAGENT_SESSION_MARKER,
  withSubagentTasks,
  type CoreActorRuntime,
} from "#embed/core-subagents.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import {
  createActorLineStore,
  storedLineCount,
  streamStoredEvents,
  streamStoredLines,
  type ActorLineStore,
} from "#hosts/fenced/session-lines.js";
import { createImportedHistoryMessages } from "#harness/messages.js";
import {
  casSessionRecord,
  createInitialSessionRecord,
  parseSessionRecord,
  saveHistoryChunks,
  scanAlarmIndex,
  sessionStorageKey,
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
  getLoadedAgentInternals,
  registerSessionStrategy,
  type RuntimeBackend,
  type RuntimeSessionOpenOptions,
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
  EncryptionConfig,
  IndexedDbStrategyOptions,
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
  readonly encryption?: EncryptionConfig;
  readonly handoverReserveMs?: number;
  readonly leaseMs?: number;
  readonly maxDurationMs?: number;
  readonly onHandover?: (sessionId: string, wakeAt?: number) => Promise<void> | void;
  readonly shutdownSignal?: AbortSignal;
  readonly wrapStorage?: (storage: SessionStorage, blobs: PlatformBlobStore) => SessionStorage;
  readonly onNotifySession?: (sessionId: string) => Promise<void> | void;
  readonly subscribeSession?: (sessionId: string, onNotify: () => void) => () => void;
  readonly handleQueueRequest?: (
    request: Request,
    controls: {
      readonly wake: (sessionId: string) => Promise<void>;
      readonly wakeDueSessions: () => Promise<readonly string[]>;
    },
  ) => Promise<Response>;
  readonly onClose?: () => Promise<void> | void;
}

function wrapEncryptedBlobs(
  blobs: PlatformBlobStore | undefined,
  encryption: EncryptionConfig | undefined,
): PlatformBlobStore | undefined {
  if (blobs === undefined || encryption?.key === undefined) return blobs;
  return encryptedBlobStore(blobs, { secret: encryption.key });
}

function wrapEncrypted(
  storage: SessionStorage,
  encryption: EncryptionConfig | undefined,
): SessionStorage {
  if (encryption === undefined) return storage;
  if (encryption.key !== undefined) {
    return encryptedStorage(storage, { secret: encryption.key });
  }
  if (encryption.getKey !== undefined) {
    throw new Error(
      "KV storage encryption requires a static 32-byte key or HKDF CryptoKey (`encryption: { key }`).",
    );
  }
  if (encryption.required === true) {
    throw new Error("encryption.required is true, but no `key` was provided.");
  }
  return storage;
}

function buildActorRuntime(
  agentInput: RuntimeAgentInput,
  storage: SessionStorage,
  lines: ActorLineStore,
  init: StrategyInit,
  options: StorageStrategyOptions,
  notify: (sessionId: string) => void,
  liveness?: OwnerLivenessHandle,
  agentKey?: string,
): CoreActorRuntime {
  const onEvent = (sid: string) => {
    notify(sid);
  };
  const loaded = getLoadedAgentInternals(agentInput);
  if (loaded !== undefined) {
    const fenced = createFencedActorRuntime({
      agent: loaded.sessionAgent,
      capabilities: init.capabilities,
      ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
      handoverReserveMs: options.handoverReserveMs,
      hostPorts: init.hostPorts,
      isOwnerAlive: liveness?.isOwnerAlive,
      leaseMs: options.leaseMs,
      lines,
      maxDurationMs: options.maxDurationMs,
      now: init.now,
      onEvent,
      onHandover: options.onHandover,
      ownerId: liveness?.ownerId,
      resolveModel: composeModelResolver(loaded.resolveModel, init.resolveModel),
      shutdownSignal: options.shutdownSignal,
      storage,
      tools: new Map(),
    });
    return withSubagentTasks(fenced, {
      now: init.now,
      rootOf: async (id) => id,
      tasksOf: async () => [],
    });
  }
  const coreInput = (init.toCoreAgent ?? toCoreAgentInput)(agentInput, agentKey);
  return createCoreActorRuntime(coreInput, {
    capabilities: init.capabilities,
    ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
    handoverReserveMs: options.handoverReserveMs,
    hostPorts: init.hostPorts,
    isOwnerAlive: liveness?.isOwnerAlive,
    leaseMs: options.leaseMs,
    lines,
    maxDurationMs: options.maxDurationMs,
    now: init.now,
    onEvent,
    onHandover: options.onHandover,
    ownerId: liveness?.ownerId,
    resolveModel: init.resolveModel,
    shutdownSignal: options.shutdownSignal,
    storage,
  });
}

export function createStorageStrategy(
  kind: string,
  openStorage: () => SessionStorage,
  options: StorageStrategyOptions = {},
): SessionStrategy {
  return registerSessionStrategy({
    createBackend(init: StrategyInit): RuntimeBackend {
      const encrypted = wrapEncrypted(openStorage(), options.encryption);
      const blobStore =
        wrapEncryptedBlobs(options.blobs, options.encryption) ??
        createChunkedKvBlobStore(encrypted);
      const storage = options.wrapStorage ? options.wrapStorage(encrypted, blobStore) : encrypted;
      const blobBackend = createKvRuntimeBlobBackend(encrypted, blobStore);
      const lines = createActorLineStore(storage);
      const inflight = createInflightTracker();
      const liveness = options.createOwnerLiveness?.();
      const pubsub = options.createPubSub?.();
      const onNotifySession =
        options.onNotifySession ??
        (pubsub === undefined ? undefined : (sessionId: string) => pubsub.publish(sessionId));
      const subscribeSession =
        options.subscribeSession ??
        (pubsub === undefined
          ? undefined
          : (sessionId: string, onNotify: () => void) => pubsub.subscribe(sessionId, onNotify));
      const rootOf = (sessionId: string) => sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;

      const notify = (sessionId: string) => {
        if (onNotifySession === undefined) return;
        void Promise.resolve(onNotifySession(sessionId)).catch(() => undefined);
      };

      const cache = createAgentRuntimeCache(init, rootOf, (resolved, agentKey) =>
        buildActorRuntime(resolved, storage, lines, init, options, notify, liveness, agentKey),
      );

      const streamEventsFor = (
        sessionId: string,
        streamOptions?: SessionStreamOptions,
      ): AsyncIterable<SessionStreamEvent> =>
        streamStoredEvents(lines, sessionId, streamOptions, subscribeSession);

      const sessionHandle = (sessionId: string, sessionOptions?: RuntimeSessionOpenOptions) =>
        createStrategySessionHandle({
          afterCancel: (rt, id) => rt.stopTasks(id),
          afterEnd: (id) => cache.forget(id),
          beforeEnd: (rt, id) => rt.stopTasks(id),
          fallbackStartIndex: (id) => storedLineCount(storage, id),
          notify,
          openStream: streamEventsFor,
          rememberAgentKey: cache.rememberAgentKey,
          runtimeFor: cache.runtimeFor,
          sessionId,
          sessionOptions,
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
            notify(id);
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
            notify,
            runtimeFor: cache.runtimeFor,
            sessionId,
            track: inflight.track,
          }),
        deliverStepInput: (sessionId, stepInput) =>
          deliverRuntimeStepInput({
            input: stepInput,
            notify,
            runtimeFor: cache.runtimeFor,
            sessionId,
            streamEvents: streamEventsFor,
            track: inflight.track,
          }),
        readRecord,
        async seedHistory(sessionId, history, channel) {
          if ((await storage.get(sessionStorageKey(sessionId))) !== undefined) {
            return false;
          }
          const imported = history.length > 0 ? createImportedHistoryMessages(history) : [];
          const historyChunkIds =
            imported.length > 0 ? await saveHistoryChunks(storage, sessionId, imported, []) : [];
          return await casSessionRecord(storage, sessionId, (existing) =>
            existing !== undefined
              ? { kind: "done", result: false }
              : {
                  kind: "write",
                  record: {
                    ...createInitialSessionRecord(sessionId, init.now()),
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

/** Optional real-time pub/sub adapter for waking live streams across replicas in {@link storage}. */
export interface SessionPubSub {
  /** Broadcasts that new lines or state updates were committed for `sessionId`. */
  publish(sessionId: string): Promise<void> | void;
  /** Subscribes to updates for `sessionId` and returns an unsubscribe callback. */
  subscribe(sessionId: string, onNotify: () => void): () => void;
  /** Optional cleanup hook invoked when `runtime.close()` runs. */
  close?(): Promise<void> | void;
}

/** Options accepted by {@link storage} when adapting a custom {@link SessionStorage} backend. */
export interface CustomStorageStrategyOptions {
  /** Optional external blob store for spilled large values and binary attachments. */
  readonly blobs?: PlatformBlobStore;
  /** Optional encryption wrapper applied to stored KV rows and spilled blobs. */
  readonly encryption?: EncryptionConfig;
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
 * Custom KV+CAS session strategy wrapping any {@link SessionStorage} implementation.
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
      `storage({ maxValueBytes }) must be a positive finite number (received ${String(thresholdBytes)}).`,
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
