import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreActorRuntime, type CoreActorRuntime } from "#embed/core-actor.js";
import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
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
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore, type PlatformBlobStore } from "#hosts/storage/blobs.js";
import { encryptedBlobStore, encryptedStorage } from "#hosts/storage/encryption.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { DataEmittedData } from "#protocol/session-events/families/data.js";
import { STUB_CONTEXT_KEY } from "#context/key-names.js";
import { bytesToBase64 } from "#shared/bytes.js";
import type { SessionStreamOptions } from "#shared/session.js";
import { createKvRuntimeBlobBackend } from "./attachments.js";
import { toCoreAgentInput } from "./blueprint.js";
import { createControlDelivery } from "./delivery.js";
import { createIndexedDbStorage } from "./indexeddb-storage.js";
import { registerSessionStrategy, type RuntimeBackend, type StrategyInit } from "./internal.js";

export interface PlatformPubSub {
  publish(sessionId: string): Promise<void>;
  subscribe(sessionId: string, onNotify: () => void): () => void;
  close?(): Promise<void>;
}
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

async function buildActorRuntime(
  agentInput: RuntimeAgentInput,
  storage: SessionStorage,
  lines: ActorLineStore,
  init: StrategyInit,
  options: StorageStrategyOptions,
  liveness?: OwnerLivenessHandle,
): Promise<CoreActorRuntime> {
  const coreInput = await (init.toCoreAgent ?? toCoreAgentInput)(agentInput);
  return createCoreActorRuntime(coreInput, {
    capabilities: init.capabilities,
    ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
    ...(init.continuations !== undefined && {
      continuations: [createResumableToolDriver({ now: init.now }), ...init.continuations],
    }),
    createAgent: createCoreAgent,
    handoverReserveMs: options.handoverReserveMs,
    hostPorts: init.hostPorts,
    isOwnerAlive: liveness?.isOwnerAlive,
    leaseMs: options.leaseMs,
    lines,
    maxDurationMs: options.maxDurationMs,
    now: init.now,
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
      const deferredData = new Map<string, DataEmittedData[]>();
      const appendOutOfBandData = async (
        sessionId: string,
        items: readonly DataEmittedData[],
      ): Promise<boolean> => {
        if (items.length === 0) return true;
        let updated: SessionRecord | undefined;
        let deferred = false;
        const ok = await casSessionRecord(storage, sessionId, (existing) => {
          if (
            existing === undefined ||
            existing.linesClosed === true ||
            (existing.state !== undefined &&
              storedProjection(existing.state).view.session.status === "ended")
          ) {
            return { kind: "done", result: false };
          }
          if ((existing.nextLineSeq ?? 0) === 0) {
            deferred = true;
            return { kind: "done", result: true };
          }
          let seq = existing.nextLineSeq!;
          const at = new Date(init.now()).toISOString();
          const appended = items.map((item) => ({
            encoded: bytesToBase64(buildOutOfBandDataLineBytes(item, at)),
            seq: seq++,
          }));
          updated = {
            ...existing,
            nextLineSeq: seq,
            pendingLines: [...(existing.pendingLines ?? []), ...appended],
            updatedAt: init.now(),
          };
          return { kind: "write", record: updated, result: true };
        });
        if (!ok) return false;
        if (deferred) {
          let queue = deferredData.get(sessionId);
          if (queue === undefined) {
            queue = [];
            deferredData.set(sessionId, queue);
          }
          queue.push(...items);
          return true;
        }
        if (updated !== undefined) {
          await actorLines.drain(updated);
        }
        return true;
      };
      const flushDeferredData = async (sessionId: string) => {
        const queued = deferredData.get(sessionId);
        if (queued === undefined || queued.length === 0) return;
        deferredData.delete(sessionId);
        await appendOutOfBandData(sessionId, queued);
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
          if ((record.nextLineSeq ?? 0) > 0 && deferredData.has(record.sessionId)) {
            await flushDeferredData(record.sessionId);
          }
        },
      };
      const rootOf = (sessionId: string) => sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;

      const cache = createAgentRuntimeCache(init, rootOf, (resolved) =>
        buildActorRuntime(resolved, storage, actorLines, init, options, liveness),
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
        deliverContinuationWake: async (sessionId, wake) => {
          const rt = await cache.runtimeFor(sessionId);
          await inflight.track(
            rt.deliver(
              sessionId,
              { continuationWakes: [wake], deliveries: [] },
              { detached: true },
            ),
          );
        },
        deliverStepInput: (sessionId, stepInput) =>
          deliverRuntimeStepInput({
            input: stepInput,
            runtimeFor: cache.runtimeFor,
            sessionId,
            streamEvents: streamEventsFor,
            track: inflight.track,
          }),
        emitData: (sessionId, data) => appendOutOfBandData(sessionId, [data]),
        endSession: async (sessionId, endOpts) => {
          const rt = await cache.runtimeFor(sessionId);
          const deliveryId = endOpts?.deliveryId ?? `end_${crypto.randomUUID()}`;
          const startIndex = await storedLineCount(storage, sessionId);
          const drivePromise = inflight.track(
            (async () => {
              try {
                await rt.stopTasks(sessionId);
                await rt.end(sessionId, endOpts?.reason, deliveryId);
              } finally {
                cache.forget(sessionId);
              }
            })(),
            endOpts?.waitUntil,
          );
          return createControlDelivery({
            deliveryId,
            openStream: (streamOptions) => streamEventsFor(sessionId, streamOptions),
            run: drivePromise.then(() => ({ sessionEnded: true })),
            sessionId,
            startIndex,
          });
        },
        readRecord,
        async patchChannelState(sessionId, patch) {
          await casSessionRecord(storage, sessionId, (existing) => {
            if (existing === undefined || existing.linesClosed === true) {
              return { kind: "done", result: undefined };
            }
            const currentChannel = existing.channel;
            if (currentChannel !== undefined && currentChannel.channelKey !== patch.channelKey) {
              return { kind: "done", result: undefined };
            }
            const nextChannel =
              patch.statePatch !== undefined
                ? {
                    auth: currentChannel?.auth ?? null,
                    channelKey: patch.channelKey,
                    ...(patch.continuationToken !== undefined
                      ? { continuationToken: patch.continuationToken }
                      : currentChannel?.continuationToken !== undefined
                        ? { continuationToken: currentChannel.continuationToken }
                        : {}),
                    dispatchedSeq: currentChannel?.dispatchedSeq ?? (existing.nextLineSeq ?? 0) - 1,
                    state: { ...currentChannel?.state, ...patch.statePatch },
                    ...(currentChannel?.turnId !== undefined && { turnId: currentChannel.turnId }),
                  }
                : currentChannel;
            const nextUserState =
              patch.userStatePatch !== undefined
                ? { ...existing.userState, ...patch.userStatePatch }
                : existing.userState;
            return {
              kind: "write",
              record: {
                ...existing,
                ...(nextChannel !== undefined && { channel: nextChannel }),
                ...(nextUserState !== undefined && { userState: nextUserState }),
                updatedAt: init.now(),
              },
              result: undefined,
            };
          });
        },
        async seedHistory(sessionId, history, channel, toolStubs) {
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
                    ...(toolStubs !== undefined && {
                      harnessState: { [STUB_CONTEXT_KEY]: toolStubs },
                    }),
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
