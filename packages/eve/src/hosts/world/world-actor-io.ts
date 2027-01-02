import type { HarnessModelMessage } from "#harness/messages.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { eveGlobal } from "#shared/eve-global.js";
import { createUlid as ulid } from "#shared/ulid.js";
import {
  concatBytes,
  sha256Hex,
  verifyBlob,
  worldStreamBlobs,
  type BlobMeta,
  type BlobRef,
  type PlatformBlobStore as BlobStore,
} from "#hosts/storage/blobs.js";
import {
  resolveWorldCipher,
  resolveWorldEncryption,
  type WorldCipher,
  type WorldEncryption,
} from "#hosts/storage/encryption.js";
import { applyRecordDelta, diffRecord, type RecordDelta } from "#hosts/storage/record-delta.js";
import type {
  WorldEvent,
  WorldPort,
  WorldQueueOptions,
  WorldQueueResult,
  WorldRun,
  WorldStreamWriteSession,
} from "./world-port.js";
import {
  assertSessionRecordV1,
  createInitialSessionRecord,
  deliveryIdOf,
  activeTurnOf,
  mergeCancelRequested,
  saveHistoryChunks,
  splitSessionContext,
  type PendingDelivery,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import type { SessionTransferState } from "#execution/session/checkpoint.js";

export const WORKFLOW_NAME = "eve/session";
export const TOKEN_PREFIX = "eve:session:";
export const CONTINUATION_TOKEN_PREFIX = "eve:cont:";
const PERSISTED_SANDBOX_STATE_KEY = "eve.runtime.sandboxState";
const SUBAGENT_MARKER = "::sub::";
const DEFAULT_INLINE_PAYLOAD_LIMIT_BYTES = 256 * 1024;
const DEFAULT_QUEUE_NAMESPACE = "eve";
const CHECKPOINT_STEP = "eve.checkpoint";
const DELTA_STEP = "eve.delta";
const MAX_CAS_RETRIES = 16;
const MAX_DELTA_CHAIN = 16;
const FIRST_PAGE = MAX_DELTA_CHAIN + 8;
const WARM_RUNS = 256;
const WARM_CHUNKS = 1024;
const NEXT_PAGE = 100;
const STREAM_PAGE = 1000;
const MAX_FEED_LINES = 128;
const BLOB_TAG = 0;
const STREAM_WRITE_ATTEMPTS = 3;
const utf8 = new TextEncoder();
const text = new TextDecoder();

export type MailboxEntry =
  | { readonly kind: "input"; readonly input: PendingDelivery }
  | { readonly kind: "cancel"; readonly turnId?: string };

export interface StreamSeek {
  readonly seq: number;
  readonly chunkIndex: number;
  readonly epoch: number;
}

interface ConfirmedLine {
  readonly epoch: number;
  readonly json: string;
  readonly seq: number;
}

interface LocalLineFeed {
  epoch: number;
  firstSeq: number;
  nextSeq: number;
  active: boolean;
  closed: boolean;
  readonly lines: Map<number, ConfirmedLine>;
  readonly waiters: Set<() => void>;
}

export interface WorldSessionRecord extends Omit<
  SessionRecord,
  "pendingLines" | "retiredChunkIds"
> {
  readonly agentKey?: string;
  readonly consecutiveCutoffs?: number;
  readonly linesDirty?: true;
  readonly historyTail?: readonly HarnessModelMessage[];
  readonly stagedLines?: readonly { readonly seq: number; readonly line: StoredLine }[];
  readonly streamSeek?: StreamSeek;
}

interface Checkpoint {
  readonly v: 1;
  readonly record: WorldSessionRecord;
  readonly inputsThrough: number;
}

interface Delta {
  readonly v: 1;
  readonly delta: RecordDelta;
  readonly inputsThrough: number;
}

export interface RunHandle {
  readonly runId: string;
  readonly hookId: string;
  readonly token: string;
  readonly sessionId: string;
  readonly cipher: WorldCipher;
  readonly streamName: string;
  readonly chunks: SessionStorage;
}

export interface Cursor {
  readonly seqInBand: number;
  readonly knownSeq: number;
  readonly stored?: WorldSessionRecord;
  readonly chain: number;
  readonly checkpointBytes?: number;
}

export interface View {
  readonly cursor: Cursor;
  readonly record: WorldSessionRecord | undefined;
}

export type Plan<T> =
  | { readonly kind: "done"; readonly result: T }
  | { readonly kind: "write"; readonly record: WorldSessionRecord; readonly result: T };

export type StreamEntry =
  | { readonly kind: "line"; readonly seq: number; readonly epoch: number; readonly json: string }
  | { readonly kind: "skip"; readonly seq: number; readonly epoch: number }
  | { readonly kind: "mark"; readonly epoch: number; readonly nonce: string };

export interface WakeInput {
  readonly eve: 1;
  readonly sessionId: string;
  readonly reason: "alarm" | "backstop" | "handover" | "drive";
  readonly agentKey?: string;
  readonly route?: readonly string[];
  readonly wakeAt?: number;
}

export interface WorldIoConfig {
  readonly world: WorldPort;
  readonly blobStore?: BlobStore;
  readonly encryption?: WorldEncryption;
  readonly getEncryptionKeyForRun?: (runId: string) => Promise<Uint8Array | undefined>;
  readonly requireEncryption?: boolean;
  readonly bindRunId?: boolean;
  readonly deploymentId?: string;
  readonly inlinePayloadLimitBytes?: number;
  readonly isSessionPinned?: (sessionId: string) => boolean;
  readonly queueNamespace?: string;
  readonly route?: readonly string[];
}

export interface LineWriter {
  put(seq: number, json: string | undefined, committed?: boolean): void;
  flush(): Promise<void>;
  release(): Promise<void>;
  closeStream(): Promise<void>;
  confirmed(): number;
  confirmedSeek(): StreamSeek | undefined;
  stop(): void;
}

export interface EventsChannelPool {
  acquire(runId: string): (() => void) | undefined;
  warm(runId: string): void;
  evict(runId: string): void;
  close(): void;
}

export interface EventsChannelPoolOptions {
  readonly idleMs?: number;
  readonly maxEntries?: number;
}

const DEFAULT_EVENTS_CHANNEL_IDLE_MS = 30_000;
const DEFAULT_EVENTS_CHANNEL_MAX_ENTRIES = 64;

export function createEventsChannelPool(
  openEventsChannel: (runId: string) => (() => void) | undefined,
  options: EventsChannelPoolOptions = {},
): EventsChannelPool {
  const idleMs = options.idleMs ?? DEFAULT_EVENTS_CHANNEL_IDLE_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_EVENTS_CHANNEL_MAX_ENTRIES;
  interface PoolEntry {
    active: number;
    idleRelease?: () => void;
    idleTimer?: ReturnType<typeof setTimeout>;
  }
  const entries = new Map<string, PoolEntry>();
  let closed = false;

  const clearIdle = (entry: PoolEntry) => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const release = entry.idleRelease;
    entry.idleRelease = undefined;
    release?.();
  };

  const evictOverflow = (keepRunId: string) => {
    if (entries.size <= maxEntries) return;
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (key === keepRunId || entry.active > 0) continue;
      entries.delete(key);
      clearIdle(entry);
    }
  };

  const parkIdle = (runId: string, entry: PoolEntry, idleRelease: () => void) => {
    const previousRelease = entry.idleRelease;
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.idleRelease = idleRelease;
    previousRelease?.();
    entries.delete(runId);
    entries.set(runId, entry);
    evictOverflow(runId);
    const timer = setTimeout(() => {
      if (entry.idleTimer !== timer) return;
      entry.idleTimer = undefined;
      const release = entry.idleRelease;
      entry.idleRelease = undefined;
      if (entry.active === 0 && entries.get(runId) === entry) {
        entries.delete(runId);
      }
      release?.();
    }, idleMs);
    timer.unref?.();
    entry.idleTimer = timer;
  };

  return {
    acquire(runId) {
      if (closed) return openEventsChannel(runId);
      let entry = entries.get(runId);
      if (entry !== undefined && entry.idleTimer !== undefined) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      const turnRelease = openEventsChannel(runId);
      if (turnRelease === undefined) return undefined;
      if (entry === undefined) {
        entry = { active: 0 };
      } else {
        entries.delete(runId);
      }
      entry.active += 1;
      entries.set(runId, entry);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        entry.active = Math.max(0, entry.active - 1);
        if (entry.active > 0) {
          turnRelease();
          return;
        }
        if (closed || idleMs <= 0) {
          if (entries.get(runId) === entry) entries.delete(runId);
          clearIdle(entry);
          turnRelease();
          return;
        }
        const freshIdle = openEventsChannel(runId);
        if (freshIdle === undefined) {
          if (entries.get(runId) === entry) entries.delete(runId);
          clearIdle(entry);
          turnRelease();
          return;
        }
        parkIdle(runId, entry, freshIdle);
        turnRelease();
      };
    },
    warm(runId) {
      if (closed || idleMs <= 0) return;
      const existing = entries.get(runId);
      if (existing !== undefined && (existing.active > 0 || existing.idleRelease !== undefined)) {
        return;
      }
      const idleRelease = openEventsChannel(runId);
      if (idleRelease === undefined) return;
      const entry: PoolEntry = existing ?? { active: 0 };
      parkIdle(runId, entry, idleRelease);
    },
    evict(runId) {
      const entry = entries.get(runId);
      if (entry === undefined) return;
      clearIdle(entry);
      if (entry.active === 0) entries.delete(runId);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const [key, entry] of entries) {
        clearIdle(entry);
        if (entry.active === 0) entries.delete(key);
      }
    },
  };
}

const slotOf = (event: Pick<WorldEvent, "eventId">) => Number(event.eventId.slice("evnt_".length));

const errorNamed = (error: unknown, name: string): boolean =>
  error instanceof Error && error.name === name;

export const isSuperseded = (error: unknown) => errorNamed(error, "InBandSupersededError");

function parentSessionOf(sessionId: string): string | undefined {
  const split = sessionId.lastIndexOf(SUBAGENT_MARKER);
  return split === -1 ? undefined : sessionId.slice(0, split);
}

export function absorb(
  record: WorldSessionRecord,
  entries: readonly MailboxEntry[],
): WorldSessionRecord {
  let { pendingInputs, cancelRequested } = record;
  for (const entry of entries) {
    if (entry.kind === "cancel") {
      cancelRequested = mergeCancelRequested(
        cancelRequested,
        entry.turnId ?? true,
        activeTurnOf(record.state),
      );
      continue;
    }
    const id = deliveryIdOf(entry.input);
    if (
      id !== undefined &&
      (record.deliveredIds?.includes(id) === true ||
        pendingInputs.some((pending) => deliveryIdOf(pending) === id))
    ) {
      continue;
    }
    pendingInputs = [...pendingInputs, entry.input];
  }
  return pendingInputs === record.pendingInputs && cancelRequested === record.cancelRequested
    ? record
    : { ...record, cancelRequested, pendingInputs };
}

const WORLD_UPGRADE =
  "Upgrade to a Workflow Spec 9 World (@workflow/world >= 5.4.2, such as @workflow/world-local >= 5.6.2, @workflow/world-postgres >= 5.5.3, or @workflow/world-vercel >= 5.9.0), or run the session on createCoreSession with a SessionStorage instead.";

export function requireFencedWorld(world: WorldPort): number {
  if (world.capabilities?.inBandFence !== true) {
    throw new Error(
      `WorldActor requires a World that declares capabilities.inBandFence === true, so two drivers can never double-commit a session; this World declares ${JSON.stringify(world.capabilities?.inBandFence ?? null)}. ${WORLD_UPGRADE}`,
    );
  }
  const spec = world.specVersion;
  if (spec === undefined || spec < 9) {
    throw new Error(
      `WorldActor requires World.specVersion >= 9 (single-orchestrator runs with in-band fencing), got ${String(spec)}. ${WORLD_UPGRADE}`,
    );
  }
  return spec;
}

export function createLineFilter(
  sessionId: string,
  initial: { readonly epoch: number; readonly next: number } = { epoch: -1, next: 0 },
) {
  let next = initial.next;
  let epoch = initial.epoch;
  return {
    get next() {
      return next;
    },
    accept(entry: StreamEntry): boolean {
      if (entry.epoch < epoch) return false;
      epoch = entry.epoch;
      if (entry.kind === "mark") return false;
      if (entry.seq < next) return false;
      if (entry.seq > next) {
        throw new Error(`Session "${sessionId}" stream skipped from line ${next} to ${entry.seq}.`);
      }
      next += 1;
      return entry.kind === "line";
    },
  };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function writeChunks(world: WorldPort, runId: string, name: string, chunks: Uint8Array[]) {
  if (world.streams.writeMulti !== undefined) {
    for (let at = 0; at < chunks.length; at += STREAM_PAGE) {
      await world.streams.writeMulti(runId, name, chunks.slice(at, at + STREAM_PAGE));
    }
  } else {
    for (const chunk of chunks) await world.streams.write(runId, name, chunk);
  }
}

async function readAll(world: WorldPort, runId: string, name: string): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await world.streams.getChunks(runId, name, { cursor, limit: STREAM_PAGE });
    for (const chunk of page.data) out.push(chunk.data);
    if (!page.hasMore || page.cursor === null) return out;
    cursor = page.cursor;
  }
}

function remember<V>(map: Map<string, V>, key: string, value: V, limit = WARM_RUNS): V {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
  return value;
}

export function createRunIo(config: WorldIoConfig, specVersion: number) {
  const { world } = config;
  const handles = new Map<string, Promise<RunHandle | undefined>>();
  const resolvedHandles = new Map<string, RunHandle>();
  const views = new Map<string, View>();
  const viewUpdatedAt = new Map<string, number>();
  const confirmed = new Map<string, StreamSeek>();
  const feeds = new Map<string, LocalLineFeed>();
  interface PendingLocalFeed {
    count: number;
    readonly waiters: Set<() => void>;
  }
  const pendingFeeds = new Map<string, PendingLocalFeed>();
  const chunkValues = new Map<string, string>();
  const chunkLoads = new Map<string, Promise<Map<string, string>>>();
  interface PooledWriteSession {
    chunkSeq: number;
    idleTimer?: ReturnType<typeof setTimeout>;
    inUse: boolean;
    readonly session: WorldStreamWriteSession;
  }
  const writeSessions = new Map<string, PooledWriteSession>();
  const clearWriteSessionTimer = (entry: PooledWriteSession) => {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  };
  const evictIdleWriteSessions = (keepRunId: string) => {
    if (writeSessions.size <= DEFAULT_EVENTS_CHANNEL_MAX_ENTRIES) return;
    for (const [key, entry] of writeSessions) {
      if (writeSessions.size <= DEFAULT_EVENTS_CHANNEL_MAX_ENTRIES) break;
      if (key === keepRunId || entry.inUse) continue;
      writeSessions.delete(key);
      clearWriteSessionTimer(entry);
      void Promise.resolve(entry.session.release?.() ?? entry.session.dispose?.()).catch(
        () => undefined,
      );
    }
  };
  const acquireWriteSession = (handle: RunHandle): PooledWriteSession | undefined => {
    if (world.streams.createWriteSession === undefined) return undefined;
    const existing = writeSessions.get(handle.runId);
    if (existing !== undefined && !existing.inUse) {
      clearWriteSessionTimer(existing);
      existing.inUse = true;
      writeSessions.delete(handle.runId);
      writeSessions.set(handle.runId, existing);
      return existing;
    }
    const created: PooledWriteSession = {
      chunkSeq: 0,
      inUse: true,
      session: world.streams.createWriteSession(handle.runId, handle.streamName, {
        writerId: `wrtr_${ulid()}`,
      }),
    };
    if (existing === undefined) {
      writeSessions.set(handle.runId, created);
      evictIdleWriteSessions(handle.runId);
    }
    return created;
  };
  const releaseWriteSession = (runId: string, entry: PooledWriteSession) => {
    entry.inUse = false;
    if (writeSessions.get(runId) !== entry) {
      void Promise.resolve(entry.session.release?.()).catch(() => undefined);
      return;
    }
    clearWriteSessionTimer(entry);
    const timer = setTimeout(() => {
      if (entry.idleTimer !== timer || entry.inUse) return;
      entry.idleTimer = undefined;
      if (writeSessions.get(runId) === entry) writeSessions.delete(runId);
      void Promise.resolve(entry.session.release?.()).catch(() => undefined);
    }, DEFAULT_EVENTS_CHANNEL_IDLE_MS);
    timer.unref?.();
    entry.idleTimer = timer;
  };
  const disposeWriteSession = (runId: string, entry: PooledWriteSession) => {
    entry.inUse = false;
    clearWriteSessionTimer(entry);
    if (writeSessions.get(runId) === entry) writeSessions.delete(runId);
    void Promise.resolve(entry.session.dispose?.()).catch(() => undefined);
  };
  const closeWriteSession = async (runId: string, entry: PooledWriteSession) => {
    entry.inUse = false;
    clearWriteSessionTimer(entry);
    if (writeSessions.get(runId) === entry) writeSessions.delete(runId);
    await entry.session.close();
  };
  const closeIo = () => {
    for (const [key, entry] of writeSessions) {
      clearWriteSessionTimer(entry);
      writeSessions.delete(key);
      void Promise.resolve(entry.session.dispose?.()).catch(() => undefined);
    }
    for (const [key, entry] of pendingFeeds) {
      pendingFeeds.delete(key);
      entry.count = 0;
      for (const wake of entry.waiters) wake();
      entry.waiters.clear();
    }
  };
  const wakePendingFeed = (runId: string) => {
    const entry = pendingFeeds.get(runId);
    if (entry === undefined) return;
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
  };
  const prepareLocalFeed = (handle: RunHandle): (() => void) => {
    let entry = pendingFeeds.get(handle.runId);
    if (entry === undefined) {
      entry = { count: 0, waiters: new Set() };
      pendingFeeds.set(handle.runId, entry);
    }
    entry.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.count -= 1;
      if (entry.count <= 0) {
        if (pendingFeeds.get(handle.runId) === entry) pendingFeeds.delete(handle.runId);
        for (const wake of entry.waiters) wake();
        entry.waiters.clear();
      }
    };
  };
  const wakeFeed = (feed: LocalLineFeed) => {
    for (const wake of feed.waiters) wake();
    feed.waiters.clear();
  };
  const trimFeed = (feed: LocalLineFeed) => {
    while (feed.lines.size > MAX_FEED_LINES) {
      const oldest = feed.lines.keys().next().value;
      if (oldest === undefined) break;
      feed.lines.delete(oldest);
      if (oldest + 1 > feed.firstSeq) feed.firstSeq = oldest + 1;
    }
  };
  const rememberFeed = (runId: string, feed: LocalLineFeed): void => {
    feeds.delete(runId);
    feeds.set(runId, feed);
    if (feeds.size <= WARM_RUNS) return;
    for (const [key, entry] of feeds) {
      if (feeds.size <= WARM_RUNS) return;
      if (key === runId || entry.active || entry.waiters.size > 0) continue;
      feeds.delete(key);
    }
    while (feeds.size > WARM_RUNS) {
      const oldestKey = feeds.keys().next().value;
      if (oldestKey === undefined || oldestKey === runId) break;
      const evicted = feeds.get(oldestKey);
      feeds.delete(oldestKey);
      if (evicted !== undefined) {
        evicted.active = false;
        wakeFeed(evicted);
      }
    }
  };
  const inlineLimit = config.inlinePayloadLimitBytes ?? DEFAULT_INLINE_PAYLOAD_LIMIT_BYTES;
  const queueNamespace = config.queueNamespace ?? DEFAULT_QUEUE_NAMESPACE;
  const topic = `__${queueNamespace}_wkf_workflow_session`;
  const encryption = resolveWorldEncryption(config, world);
  const blobs = config.blobStore ?? worldStreamBlobs(world);

  const sealJson = async (
    handle: RunHandle,
    json: string,
    context: string,
  ): Promise<Uint8Array> => {
    const sealed = await handle.cipher.seal(utf8.encode(json), context);
    if (sealed.byteLength <= inlineLimit) return sealed;
    const meta: BlobMeta = { context, runId: handle.runId, sessionId: handle.sessionId };
    const stored = await blobs.put(sealed, meta);
    const ref: BlobRef = {
      bytes: sealed.byteLength,
      id: stored.id,
      sha256: await sha256Hex(sealed),
    };
    if (stored.sha256 !== ref.sha256 || stored.bytes !== ref.bytes) {
      throw new Error(
        `The blob store returned a reference for "${stored.id}" whose sha256 or size does not match the bytes eve stored; refusing to commit a pointer to the wrong blob.`,
      );
    }
    return handle.cipher.seal(
      concatBytes([new Uint8Array([BLOB_TAG]), utf8.encode(JSON.stringify(ref))]),
      context,
    );
  };

  const seal = (handle: RunHandle, value: unknown, context: string): Promise<Uint8Array> =>
    sealJson(handle, JSON.stringify(value), context);

  const open = async <T>(handle: RunHandle, payload: unknown, context: string): Promise<T> => {
    if (!(payload instanceof Uint8Array)) {
      throw new Error("Workflow event payload is not a binary eve envelope.");
    }
    const plain = await handle.cipher.open(payload, context);
    if (plain[0] !== BLOB_TAG) return JSON.parse(text.decode(plain)) as T;
    const ref = JSON.parse(text.decode(plain.subarray(1))) as BlobRef;
    const meta: BlobMeta = { context, runId: handle.runId, sessionId: handle.sessionId };
    const sealed = await verifyBlob(ref, await blobs.get(ref, meta), `on run "${handle.runId}"`);
    return JSON.parse(text.decode(await handle.cipher.open(sealed, context))) as T;
  };

  const chunkStreamOf = (handle: RunHandle) => `strm_${handle.runId.slice("wrun_".length)}_c`;

  const loadAllChunks = (handle: RunHandle): Promise<Map<string, string>> => {
    const existing = chunkLoads.get(handle.runId);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      const loaded = new Map<string, string>();
      const rawChunks = await readAll(world, handle.runId, chunkStreamOf(handle)).catch(() => []);
      for (const raw of rawChunks) {
        if (!(raw instanceof Uint8Array)) continue;
        const entry = await open<{ readonly k: string; readonly v: string }>(
          handle,
          raw,
          "chunk",
        ).catch(() => undefined);
        if (entry !== undefined && typeof entry.k === "string" && typeof entry.v === "string") {
          loaded.set(entry.k, entry.v);
          remember(chunkValues, `${handle.runId}\n${entry.k}`, entry.v, WARM_CHUNKS);
        }
      }
      return loaded;
    })().finally(() => {
      if (chunkLoads.get(handle.runId) === pending) chunkLoads.delete(handle.runId);
    });
    chunkLoads.set(handle.runId, pending);
    return pending;
  };

  const chunkStore = (handleRef: () => RunHandle): SessionStorage => {
    const legacyStreamOf = async (key: string) =>
      `strm_${handleRef().runId.slice("wrun_".length)}_c_${await handleRef().cipher.name(key)}`;
    return {
      async cas(key, _expected, value) {
        const handle = handleRef();
        await writeChunks(world, handle.runId, chunkStreamOf(handle), [
          await seal(handle, { k: key, v: value }, "chunk"),
        ]);
        remember(chunkValues, `${handle.runId}\n${key}`, value, WARM_CHUNKS);
        return { ok: true, version: "1" };
      },
      async delete() {},
      async get(key) {
        const handle = handleRef();
        const cacheKey = `${handle.runId}\n${key}`;
        const known = chunkValues.get(cacheKey);
        if (known !== undefined) return { value: known, version: "1" };
        const loadedMap = await loadAllChunks(handle);
        const loaded = loadedMap.get(key) ?? chunkValues.get(cacheKey);
        if (loaded !== undefined) return { value: loaded, version: "1" };
        const page = await world.streams
          .getChunks(handle.runId, await legacyStreamOf(key), { limit: 1 })
          .catch(() => ({ cursor: null, data: [], hasMore: false }));
        const first = page.data[0]?.data;
        if (!(first instanceof Uint8Array)) return undefined;
        const value = await open<string>(handle, first, key);
        return { value: remember(chunkValues, cacheKey, value, WARM_CHUNKS), version: "1" };
      },
      list: async () => [],
    };
  };

  const encryptedParent = async (sessionId: string): Promise<boolean> => {
    const parentId = parentSessionOf(sessionId);
    if (parentId === undefined) return false;
    const parent = await openHandle(parentId, false);
    return parent?.cipher.encrypted === true;
  };

  const handleFor = async (
    sessionId: string,
    runId: string,
    run: Pick<WorldRun, "deploymentId" | "encryptionPublicKey" | "executionContext"> | undefined,
  ): Promise<RunHandle> => {
    const key = await encryption.keyOf?.(
      runId,
      run?.deploymentId !== undefined ? { deploymentId: run.deploymentId } : undefined,
    );
    const cipher = await resolveWorldCipher({
      bindRunId: config.bindRunId,
      key,
      required:
        encryption.required ||
        run?.encryptionPublicKey !== undefined ||
        run?.executionContext?.eveEncryption === "aes-256-gcm" ||
        (await encryptedParent(sessionId)),
      runId,
    });
    const handle: RunHandle = {
      chunks: chunkStore(() => handle),
      cipher,
      hookId: `hook_${runId.slice("wrun_".length)}`,
      runId,
      sessionId,
      streamName: `strm_${runId.slice("wrun_".length)}_eve`,
      token: `${TOKEN_PREFIX}${sessionId}`,
    };
    return handle;
  };

  const resolve = async (
    sessionId: string,
    create: boolean,
    options?: { readonly knownNew?: boolean; readonly route?: readonly string[] },
  ): Promise<RunHandle | undefined> => {
    const knownNew = options?.knownNew === true;
    const effectiveRoute = options?.route ?? config.route;
    const token = `${TOKEN_PREFIX}${sessionId}`;
    const hook =
      create && knownNew
        ? undefined
        : await world.hooks.getByToken(token).catch((error: unknown) => {
            if (errorNamed(error, "HookNotFoundError")) return undefined;
            throw error;
          });
    let runId = hook?.runId;
    if (runId === undefined) {
      if (!create) return undefined;
      const minted = world.createRunId?.();
      runId =
        minted === undefined
          ? `wrun_${ulid()}`
          : minted.startsWith("wrun_")
            ? minted
            : `wrun_${minted}`;
      const handle = await handleFor(sessionId, runId, undefined);
      try {
        const created = await world.events.create(runId, {
          eventData: {
            deploymentId:
              config.deploymentId ?? globalThis.process?.env?.VERCEL_DEPLOYMENT_ID ?? "eve",
            executionContext: {
              eveEncryption: handle.cipher.encrypted ? "aes-256-gcm" : "none",
              queueNamespace,
              replay: false,
              ...(effectiveRoute !== undefined &&
                effectiveRoute.length > 0 && { route: [...effectiveRoute] }),
            },
            input: await handle.cipher.seal(utf8.encode(JSON.stringify({ v: 1 }))),
            startHook: { token },
            workflowName: WORKFLOW_NAME,
          },
          eventType: "run_created",
          specVersion,
        });
        const createdSlot = created.event === undefined ? Number.NaN : slotOf(created.event);
        const startParams =
          Number.isSafeInteger(createdSlot) && createdSlot > 0
            ? { eventCount: createdSlot, expectedSeqInBand: 1, inBand: true }
            : { inBand: true };
        try {
          const started = await world.events.create(
            runId,
            { eventType: "run_started", specVersion },
            startParams,
          );
          const startedSlot = started.event === undefined ? Number.NaN : slotOf(started.event);
          if (Number.isSafeInteger(startedSlot) && startedSlot > 0) {
            remember(views, handle.runId, {
              cursor: { chain: 0, knownSeq: startedSlot, seqInBand: 2, stored: undefined },
              record: undefined,
            });
          }
        } catch (startError) {
          if (!isSuperseded(startError)) throw startError;
        }
        return handle;
      } catch (error) {
        const winner = (error as { conflictingRunId?: unknown }).conflictingRunId;
        if (!errorNamed(error, "HookConflictError") || typeof winner !== "string") throw error;
        runId = winner;
      }
    }
    const existingRun = await world.runs.get(runId, { resolveData: "none" });
    if (create && existingRun?.status === "pending") {
      try {
        await world.events.create(
          runId,
          { eventType: "run_started", specVersion },
          { eventCount: 1, expectedSeqInBand: 1, inBand: true },
        );
      } catch (startError) {
        if (!isSuperseded(startError)) throw startError;
      }
    }
    return handleFor(sessionId, runId, existingRun);
  };

  const MAX_CACHED_HANDLES = 1_000;
  const evictStaleHandles = (keepSessionId: string) => {
    if (handles.size <= MAX_CACHED_HANDLES) return;
    for (const key of handles.keys()) {
      if (handles.size <= MAX_CACHED_HANDLES) break;
      if (key === keepSessionId || config.isSessionPinned?.(key) === true) continue;
      handles.delete(key);
      resolvedHandles.delete(key);
    }
  };

  const cache = (sessionId: string, pending: Promise<RunHandle | undefined>) => {
    const tracked = pending.then(
      (handle) => {
        if (handle === undefined) {
          if (handles.get(sessionId) === tracked) {
            handles.delete(sessionId);
            resolvedHandles.delete(sessionId);
          }
        } else if (handles.get(sessionId) === tracked) {
          resolvedHandles.delete(sessionId);
          resolvedHandles.set(sessionId, handle);
        }
        return handle;
      },
      (error: unknown) => {
        if (handles.get(sessionId) === tracked) {
          handles.delete(sessionId);
          resolvedHandles.delete(sessionId);
        }
        throw error;
      },
    );
    handles.delete(sessionId);
    handles.set(sessionId, tracked);
    evictStaleHandles(sessionId);
    return tracked;
  };

  const openHandle = async (
    sessionId: string,
    create: boolean,
    options?: { readonly knownNew?: boolean; readonly route?: readonly string[] },
  ): Promise<RunHandle | undefined> => {
    const existing = handles.get(sessionId);
    if (existing !== undefined) {
      handles.delete(sessionId);
      handles.set(sessionId, existing);
    }
    const cached = await existing;
    if (cached !== undefined || !create)
      return cached ?? cache(sessionId, resolve(sessionId, false));
    return cache(sessionId, resolve(sessionId, true, options));
  };

  const adopt = (sessionId: string, run: WorldRun) =>
    handles.get(sessionId) ?? cache(sessionId, handleFor(sessionId, run.runId, run));

  const mailboxOf = async (
    handle: RunHandle,
    event: WorldEvent,
  ): Promise<MailboxEntry | undefined> => {
    if (event.eventType !== "hook_received" || event.correlationId !== handle.hookId) {
      return undefined;
    }
    return open<MailboxEntry>(handle, event.eventData?.payload, "mailbox");
  };

  const load = async (handle: RunHandle): Promise<View> => {
    for (let attempt = 1; attempt <= MAX_CAS_RETRIES; attempt += 1) {
      const mail: { readonly slot: number; readonly entry: MailboxEntry }[] = [];
      const deltas: Delta[] = [];
      let checkpoint: Checkpoint | undefined;
      let inputsThrough: number | undefined;
      let snapshot: { readonly seq: number; readonly seqInBand: number } | undefined;
      let knownSeq = 0;
      let cursor: string | undefined;
      scan: for (let limit = FIRST_PAGE; ; limit = NEXT_PAGE) {
        const page = await world.events.list({
          pagination: { cursor, limit, sortOrder: "desc" },
          resolveData: "all",
          runId: handle.runId,
          specVersion,
        });
        snapshot ??= page.snapshot;
        for (const event of page.data) {
          const slot = slotOf(event);
          knownSeq = Math.max(knownSeq, slot);
          if (checkpoint !== undefined && slot <= checkpoint.inputsThrough) break scan;
          const entry = await mailboxOf(handle, event);
          if (entry !== undefined) mail.push({ entry, slot });
          else if (checkpoint === undefined && event.eventType === "step_started") {
            const { input, stepName } = event.eventData ?? {};
            if (stepName === DELTA_STEP) {
              const delta = await open<Delta>(handle, input, "delta");
              inputsThrough ??= delta.inputsThrough;
              deltas.push(delta);
            } else if (stepName === CHECKPOINT_STEP) {
              checkpoint = await open<Checkpoint>(handle, input, "checkpoint");
              assertSessionRecordV1(checkpoint.record);
              inputsThrough ??= checkpoint.inputsThrough;
            }
          }
        }
        if (!page.hasMore || page.cursor === null) break;
        cursor = page.cursor;
      }
      if (snapshot === undefined) {
        const probe = await world.events.list({
          pagination: { limit: 1, sortOrder: "asc" },
          resolveData: "none",
          runId: handle.runId,
          specVersion,
        });
        if (probe.snapshot === undefined) {
          throw new Error(
            `World returned no in-band snapshot for run "${handle.runId}"; WorldActor needs a Spec 9+ inBandFence World.`,
          );
        }
        if (probe.snapshot.seq !== knownSeq) {
          if (attempt < MAX_CAS_RETRIES) continue;
          throw new Error(
            `Failed to read a consistent in-band snapshot for run "${handle.runId}" after ${MAX_CAS_RETRIES} attempts.`,
          );
        }
        snapshot = probe.snapshot;
      }
      if (checkpoint === undefined && deltas.length > 0) {
        throw new Error(
          `Run "${handle.runId}" has ${deltas.length} WorldActor record deltas but no base checkpoint; refusing to rebuild session "${handle.sessionId}" from a partial log.`,
        );
      }
      const stored = deltas.reduceRight<WorldSessionRecord | undefined>(
        (record, { delta }) => applyRecordDelta(record!, delta),
        checkpoint?.record,
      );
      const foreign = mail
        .filter(({ slot }) => inputsThrough === undefined || slot > inputsThrough)
        .reverse()
        .map(({ entry }) => entry);
      const base =
        stored ??
        (foreign.length > 0 ? createInitialSessionRecord(handle.sessionId, Date.now()) : undefined);
      remember(viewUpdatedAt, handle.runId, Date.now());
      return remember(views, handle.runId, {
        cursor: {
          chain: deltas.length,
          knownSeq: Math.max(knownSeq, snapshot.seq),
          seqInBand: snapshot.seqInBand,
          stored,
        },
        record: base === undefined ? undefined : absorb(base, foreign),
      });
    }
    throw new Error(`Failed to load WorldActor run "${handle.runId}".`);
  };

  const eventsBetween = async (handle: RunHandle, after: number, before: number) => {
    const found: WorldEvent[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await world.events.list({
        pagination: { cursor, limit: NEXT_PAGE, sortOrder: "desc" },
        resolveData: "all",
        runId: handle.runId,
        specVersion,
      });
      for (const event of page.data) {
        const slot = slotOf(event);
        if (slot <= after) return found.reverse();
        if (slot < before) found.push(event);
      }
      if (!page.hasMore || page.cursor === null) return found.reverse();
      cursor = page.cursor;
    }
  };

  const write = async (
    handle: RunHandle,
    cursor: Cursor,
    record: WorldSessionRecord,
  ): Promise<{ readonly cursor: Cursor; readonly foreign: readonly MailboxEntry[] }> => {
    const inputsThrough = cursor.knownSeq;
    const delta =
      cursor.stored === undefined || cursor.chain >= MAX_DELTA_CHAIN
        ? undefined
        : diffRecord(cursor.stored, record);
    const deltaJson =
      delta === undefined
        ? undefined
        : JSON.stringify({ delta, inputsThrough, v: 1 } satisfies Delta);
    const needCheckpointJson =
      deltaJson === undefined ||
      cursor.checkpointBytes === undefined ||
      deltaJson.length >= cursor.checkpointBytes;
    const checkpointJson = needCheckpointJson
      ? JSON.stringify({ inputsThrough, record, v: 1 } satisfies Checkpoint)
      : undefined;
    const full =
      deltaJson === undefined ||
      (checkpointJson !== undefined && deltaJson.length >= checkpointJson.length);
    const correlationId = `step_${ulid()}`;
    const result = await world.events
      .create(
        handle.runId,
        {
          correlationId,
          eventData: {
            attempt: 1,
            inline: true,
            input: full
              ? await sealJson(handle, checkpointJson!, "checkpoint")
              : await sealJson(handle, deltaJson!, "delta"),
            stepName: full ? CHECKPOINT_STEP : DELTA_STEP,
          },
          eventType: "step_started",
          specVersion,
        },
        { eventCount: cursor.knownSeq, expectedSeqInBand: cursor.seqInBand, inBand: true },
      )
      .catch(async (error: unknown) => {
        if (isSuperseded(error)) throw error;
        const status =
          error &&
          typeof error === "object" &&
          ("status" in error ? error.status : "statusCode" in error ? error.statusCode : undefined);
        if (typeof status === "number" && status >= 400 && status < 500 && status !== 408)
          throw error;
        const tail = await world.events
          .list({
            pagination: { limit: FIRST_PAGE, sortOrder: "desc" },
            resolveData: "none",
            runId: handle.runId,
            specVersion,
          })
          .catch(() => undefined);
        const event = tail?.data.find((candidate) => candidate.eventType === "step_started");
        if (event?.correlationId !== correlationId || slotOf(event) <= cursor.knownSeq) throw error;
        return { event, events: [], hasMore: false };
      });
    const slot = slotOf(result.event!);
    const between: WorldEvent[] =
      result.hasMore === true || (result.events?.length ?? 0) < slot - cursor.knownSeq - 1
        ? await eventsBetween(handle, cursor.knownSeq, slot)
        : [...(result.events ?? [])];
    const foreign: MailboxEntry[] = [];
    for (const event of between) {
      const entry = await mailboxOf(handle, event);
      if (entry !== undefined) foreign.push(entry);
    }
    const next: Cursor = {
      chain: full ? 0 : cursor.chain + 1,
      checkpointBytes: full ? checkpointJson!.length : cursor.checkpointBytes,
      knownSeq: slot,
      seqInBand: cursor.seqInBand + 1,
      stored: record,
    };
    const cached = views.get(handle.runId);
    if (cached === undefined || cached.cursor.knownSeq <= next.knownSeq) {
      remember(viewUpdatedAt, handle.runId, Date.now());
      remember(views, handle.runId, { cursor: next, record: absorb(record, foreign) });
    }
    return { cursor: next, foreign };
  };

  const post = async (handle: RunHandle, entry: MailboxEntry, resumeId?: string) => {
    const payload = await seal(handle, entry, "mailbox");
    const resumePayloadDigest = resumeId !== undefined ? await sha256Hex(payload) : undefined;
    await world.events.create(
      handle.runId,
      {
        correlationId: handle.hookId,
        eventData: { payload, token: handle.token },
        eventType: "hook_received",
        specVersion,
      },
      {
        inBand: false,
        ...(resumeId !== undefined && { resumeId, resumePayloadDigest }),
      },
    );
  };

  const cas = async <T>(
    handle: RunHandle,
    plan: (current: WorldSessionRecord | undefined, view: View) => Plan<T> | Promise<Plan<T>>,
  ): Promise<{
    readonly result: T;
    readonly written?: { cursor: Cursor; record: WorldSessionRecord };
  }> => {
    const warm = views.get(handle.runId);
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const cached = attempt === 0 ? warm : undefined;
      const view = cached ?? (await load(handle));
      const step = await plan(view.record, view);
      if (step.kind === "done") {
        if (cached !== undefined) continue;
        return { result: step.result };
      }
      try {
        const written = await write(handle, view.cursor, step.record);
        return {
          result: step.result,
          written: { cursor: written.cursor, record: absorb(step.record, written.foreign) },
        };
      } catch (error) {
        if (!isSuperseded(error)) throw error;
      }
    }
    throw new Error(
      `Failed to commit WorldActor state for session "${handle.sessionId}" after ${MAX_CAS_RETRIES} in-band fence retries.`,
    );
  };

  const encodeEntry = (entry: StreamEntry): string =>
    entry.kind === "mark"
      ? `M ${entry.epoch} ${entry.nonce}`
      : entry.kind === "skip"
        ? `S ${entry.seq} ${entry.epoch}`
        : `${entry.seq} ${entry.epoch} ${entry.json}`;

  const decodeEntry = async (handle: RunHandle, chunk: Uint8Array): Promise<StreamEntry> => {
    const raw = text.decode(await handle.cipher.open(chunk, handle.streamName));
    const first = raw.indexOf(" ");
    const second = raw.indexOf(" ", first + 1);
    const head = raw.slice(0, first);
    if (head === "M") {
      return {
        epoch: Number(raw.slice(first + 1, second)),
        kind: "mark",
        nonce: raw.slice(second + 1),
      };
    }
    if (head === "S") {
      return {
        epoch: Number(raw.slice(second + 1)),
        kind: "skip",
        seq: Number(raw.slice(first + 1, second)),
      };
    }
    return {
      epoch: Number(raw.slice(first + 1, second)),
      json: raw.slice(second + 1),
      kind: "line",
      seq: Number(head),
    };
  };

  const frameChunk = (bytes: Uint8Array): Uint8Array => {
    const out = new Uint8Array(4 + bytes.byteLength);
    new DataView(out.buffer, out.byteOffset, 4).setUint32(0, bytes.byteLength, false);
    out.set(bytes, 4);
    return out;
  };

  const unwrapSingleFrame = (chunk: Uint8Array): Uint8Array => {
    if (chunk.byteLength >= 4) {
      const len = new DataView(chunk.buffer, chunk.byteOffset, 4).getUint32(0, false);
      if (len === chunk.byteLength - 4) return chunk.subarray(4);
    }
    return chunk;
  };

  const sealEntry = async (handle: RunHandle, entry: StreamEntry) =>
    frameChunk(await handle.cipher.seal(utf8.encode(encodeEntry(entry)), handle.streamName));

  const fenceStream = async (
    handle: RunHandle,
    epoch: number,
  ): Promise<{ readonly chunkIndex: number; readonly next: number }> => {
    const nonce = ulid();
    await writeChunks(world, handle.runId, handle.streamName, [
      await sealEntry(handle, { epoch, kind: "mark", nonce }),
    ]);
    const filter = createLineFilter(handle.sessionId);
    let chunkIndex = 0;
    for (const chunk of await readAll(world, handle.runId, handle.streamName)) {
      chunkIndex += 1;
      const entry = await decodeEntry(handle, unwrapSingleFrame(chunk));
      if (entry.kind === "mark" && entry.nonce === nonce) {
        return { chunkIndex, next: filter.next };
      }
      filter.accept(entry);
    }
    throw new Error(
      `Session "${handle.sessionId}" stream lost its takeover marker at epoch ${epoch}; refusing to write lines that could interleave with a superseded worker.`,
    );
  };

  const waitForWaiters = (waiters: Set<() => void>, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        waiters.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  };

  const beginLocalFeed = (handle: RunHandle, epoch: number, expectedSeq: number): void => {
    const existing = feeds.get(handle.runId);
    if (
      existing !== undefined &&
      !existing.closed &&
      (existing.epoch === epoch ||
        (existing.epoch === epoch - 1 && existing.nextSeq === expectedSeq))
    ) {
      existing.epoch = epoch;
      existing.active = true;
    } else {
      if (existing !== undefined) {
        existing.active = false;
        wakeFeed(existing);
      }
      rememberFeed(handle.runId, {
        active: true,
        closed: false,
        epoch,
        firstSeq: expectedSeq,
        lines: new Map(),
        nextSeq: expectedSeq,
        waiters: new Set(),
      });
    }
    wakePendingFeed(handle.runId);
  };

  const endLocalFeed = (handle: RunHandle, epoch: number, closed = false): void => {
    const existing = feeds.get(handle.runId);
    if (existing === undefined || existing.epoch !== epoch) return;
    if (closed) existing.closed = true;
    existing.active = false;
    wakeFeed(existing);
  };

  const invalidateLocalFeed = (handle: RunHandle): void => {
    const existing = feeds.get(handle.runId);
    if (existing === undefined) return;
    existing.active = false;
    wakeFeed(existing);
    feeds.delete(handle.runId);
  };

  const createLineWriter = (
    handle: RunHandle,
    epoch: number,
    start: number,
    startChunkIndex: number,
    options: {
      readonly flushMs?: number;
      readonly initialSeek?: StreamSeek;
    } = {},
  ): LineWriter => {
    const flushMs = options.flushMs ?? 0;
    const queued = new Map<number, string | undefined>();
    const committedSeqs = new Set<number>();
    let next = start;
    let localFeedNext = start;
    let chunkIndex = startChunkIndex;
    let lastSeek: StreamSeek | undefined = options.initialSeek;
    let chain: Promise<void> = Promise.resolve();
    let scheduled = false;
    let failure: unknown;
    let stopped = false;
    let pooledSession: PooledWriteSession | undefined = acquireWriteSession(handle);
    const pushToLocalFeed = (entries: readonly StreamEntry[], advancedSeq: number) => {
      const feed = feeds.get(handle.runId);
      if (feed === undefined || feed.epoch !== epoch) return;
      for (const entry of entries) {
        if (entry.kind === "line" && entry.seq >= feed.firstSeq) {
          feed.lines.set(entry.seq, { epoch, json: entry.json, seq: entry.seq });
        }
      }
      if (advancedSeq > feed.nextSeq) feed.nextSeq = advancedSeq;
      trimFeed(feed);
      wakeFeed(feed);
    };
    const flushCommittedToLocalFeed = () => {
      if (stopped) return;
      const entries: StreamEntry[] = [];
      while (queued.has(localFeedNext) && committedSeqs.has(localFeedNext)) {
        const json = queued.get(localFeedNext);
        entries.push(
          json === undefined
            ? { epoch, kind: "skip", seq: localFeedNext }
            : { epoch, json, kind: "line", seq: localFeedNext },
        );
        localFeedNext += 1;
      }
      if (entries.length > 0) pushToLocalFeed(entries, localFeedNext);
    };
    const writeBatch = async (chunks: Uint8Array[]) => {
      if (world.streams.createWriteSession !== undefined) {
        pooledSession ??= acquireWriteSession(handle);
        const active = pooledSession!;
        try {
          await active.session.write(active.chunkSeq, chunks);
          active.chunkSeq += chunks.length;
          return;
        } catch (error) {
          pooledSession = undefined;
          disposeWriteSession(handle.runId, active);
          failure = error;
          return;
        }
      }
      for (let attempt = 1; ; attempt += 1) {
        try {
          await writeChunks(world, handle.runId, handle.streamName, chunks);
          return;
        } catch (error) {
          if (attempt >= STREAM_WRITE_ATTEMPTS || stopped) {
            failure = error;
            return;
          }
          await pause(attempt * 5);
        }
      }
    };
    const pump = async () => {
      scheduled = false;
      while (!stopped && failure === undefined && queued.has(next)) {
        const batch: StreamEntry[] = [];
        while (queued.has(next + batch.length)) {
          const seq = next + batch.length;
          const json = queued.get(seq);
          batch.push(
            json === undefined ? { epoch, kind: "skip", seq } : { epoch, json, kind: "line", seq },
          );
        }
        const chunks = await Promise.all(batch.map((entry) => sealEntry(handle, entry)));
        await writeBatch(chunks);
        if (failure !== undefined || stopped) return;
        for (let index = 0; index < batch.length; index += 1) {
          queued.delete(next + index);
          committedSeqs.delete(next + index);
        }
        next += batch.length;
        if (next > localFeedNext) localFeedNext = next;
        chunkIndex += batch.length;
        lastSeek = { chunkIndex, epoch, seq: next };
        if ((confirmed.get(handle.runId)?.epoch ?? -1) <= epoch) {
          remember(confirmed, handle.runId, lastSeek);
        }
        pushToLocalFeed(batch, next);
      }
    };
    const kick = () => {
      if (scheduled || stopped) return;
      scheduled = true;
      chain = chain.then(() => (flushMs > 0 ? pause(flushMs) : undefined)).then(pump);
    };
    return {
      async closeStream() {
        const active = pooledSession;
        pooledSession = undefined;
        if (active !== undefined) {
          await closeWriteSession(handle.runId, active);
          return;
        }
        await world.streams.close(handle.runId, handle.streamName);
      },
      confirmed: () => next,
      confirmedSeek: () => lastSeek,
      async flush() {
        kick();
        await chain;
        if (failure !== undefined) throw failure;
        if (queued.size > 0 && !stopped) {
          throw new Error(
            `Session "${handle.sessionId}" stream has unwritten lines after ${next}; a commit owning them never landed.`,
          );
        }
      },
      put(seq, json, committed = true) {
        if (seq < next || stopped) return;
        queued.set(seq, json);
        if (committed) {
          committedSeqs.add(seq);
          flushCommittedToLocalFeed();
        } else {
          invalidateLocalFeed(handle);
        }
        if (queued.has(next)) kick();
      },
      async release() {
        const active = pooledSession;
        pooledSession = undefined;
        if (active === undefined) return;
        releaseWriteSession(handle.runId, active);
      },
      stop() {
        stopped = true;
        const active = pooledSession;
        pooledSession = undefined;
        if (active !== undefined) disposeWriteSession(handle.runId, active);
        endLocalFeed(handle, epoch);
      },
    };
  };

  async function* readRawStream(
    handle: RunHandle,
    follow: boolean,
    startChunk: number,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEntry> {
    if (!follow) {
      const info = await world.streams
        .getInfo(handle.runId, handle.streamName)
        .catch(() => undefined);
      if (info === undefined || info.tailIndex < 0) return;
      let cursor: string | undefined;
      let read = 0;
      while (true) {
        const page = await world.streams.getChunks(handle.runId, handle.streamName, {
          cursor,
          limit: STREAM_PAGE,
        });
        for (const chunk of page.data) {
          if (read > info.tailIndex || signal?.aborted) return;
          read += 1;
          yield await decodeEntry(handle, unwrapSingleFrame(chunk.data));
        }
        if (!page.hasMore || page.cursor === null) return;
        cursor = page.cursor;
      }
    }
    const readable = await world.streams.get(handle.runId, handle.streamName, startChunk);
    const reader = readable.getReader();
    const cancel = () => void reader.cancel(signal?.reason).catch(() => undefined);
    signal?.addEventListener("abort", cancel, { once: true });
    let pending: Uint8Array = new Uint8Array(0);
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done || signal?.aborted) return;
        if (value.byteLength === 0) continue;
        pending = pending.byteLength === 0 ? value : concatBytes([pending, value]);
        while (pending.byteLength >= 4) {
          const frameLen = new DataView(pending.buffer, pending.byteOffset, 4).getUint32(0, false);
          if (frameLen === 0 || frameLen > 16 * 1024 * 1024) {
            const raw = pending;
            pending = new Uint8Array(0);
            yield await decodeEntry(handle, raw);
            break;
          }
          if (pending.byteLength < 4 + frameLen) break;
          const payload = pending.subarray(4, 4 + frameLen);
          pending = pending.subarray(4 + frameLen);
          yield await decodeEntry(handle, payload);
        }
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async function* readStream(
    handle: RunHandle,
    options: {
      readonly fallbackSeek?: StreamSeek;
      readonly requireThrough?: number;
      readonly follow: boolean;
      readonly signal?: AbortSignal;
      readonly startIndex: number;
    },
  ): AsyncGenerator<ConfirmedLine> {
    const { fallbackSeek, follow, signal } = options;
    let cursor = options.startIndex;
    if (follow) {
      while (!signal?.aborted) {
        const currentFeed = feeds.get(handle.runId);
        if (currentFeed !== undefined && (currentFeed.active || cursor < currentFeed.firstSeq)) {
          break;
        }
        const pending = pendingFeeds.get(handle.runId);
        if (pending === undefined || pending.count <= 0) break;
        await waitForWaiters(pending.waiters, signal);
      }
      if (signal?.aborted) return;
      const feed = feeds.get(handle.runId);
      const canUseFeed =
        feed !== undefined &&
        cursor >= feed.firstSeq &&
        (feed.active ||
          (feed.nextSeq > cursor && views.get(handle.runId)?.record?.fence === feed.epoch));
      if (canUseFeed) {
        feedLoop: while (!signal?.aborted) {
          while (cursor < feed.nextSeq) {
            if (cursor < feed.firstSeq) break feedLoop;
            const entry = feed.lines.get(cursor);
            cursor += 1;
            if (entry === undefined) continue;
            yield entry;
            if (signal?.aborted) return;
          }
          if (cursor < feed.firstSeq) break;
          if (feed.closed) return;
          if (!feed.active) break;
          await waitForWaiters(feed.waiters, signal);
        }
        if (signal?.aborted) return;
      }
    }
    const cachedRecord = views.get(handle.runId)?.record;
    const recordSeek = cachedRecord?.streamSeek ?? fallbackSeek;
    const localSeek = confirmed.get(handle.runId);
    const seek =
      localSeek !== undefined &&
      cachedRecord !== undefined &&
      localSeek.epoch === cachedRecord.fence &&
      cursor >= localSeek.seq &&
      (recordSeek === undefined || localSeek.seq > recordSeek.seq)
        ? localSeek
        : recordSeek;
    const canSeek = follow && seek !== undefined && cursor >= seek.seq;
    const filter = createLineFilter(
      handle.sessionId,
      canSeek ? { epoch: seek.epoch, next: seek.seq } : undefined,
    );
    for await (const entry of readRawStream(
      handle,
      follow,
      canSeek ? seek.chunkIndex : 0,
      signal,
    )) {
      if (!filter.accept(entry) || entry.kind !== "line" || entry.seq < cursor) continue;
      yield { epoch: entry.epoch, json: entry.json, seq: entry.seq };
    }
    if (options.requireThrough !== undefined && filter.next < options.requireThrough)
      throw new Error("Incomplete World stream");
  }

  const enqueue = (
    handle: RunHandle,
    input: WakeInput,
    options: WorldQueueOptions = {},
  ): Promise<WorldQueueResult> =>
    world.queue(
      topic,
      { input, runId: handle.runId, runSpecVersion: specVersion },
      { specVersion, ...options },
    );

  const publishedThrough = async (
    handle: RunHandle,
    fence: number,
    next: number,
  ): Promise<StreamSeek | undefined> => {
    if (next <= 0) return undefined;
    const info = await world.streams
      .getInfo(handle.runId, handle.streamName)
      .catch(() => undefined);
    if (info === undefined || info.tailIndex < next - 1) return undefined;
    const signal = AbortSignal.timeout(5_000);
    for await (const tail of readRawStream(handle, true, info.tailIndex, signal)) {
      if (tail.epoch === fence && tail.kind === "line" && tail.seq + 1 === next) {
        return { chunkIndex: info.tailIndex + 1, epoch: fence, seq: next };
      }
      return undefined;
    }
    signal.throwIfAborted();
    return undefined;
  };

  const confirmedSeek = (handle: RunHandle, epoch: number): StreamSeek | undefined => {
    const mark = confirmed.get(handle.runId);
    return mark?.epoch === epoch ? mark : undefined;
  };

  const peekRecord = (sessionId: string, maxAgeMs = 30_000): WorldSessionRecord | undefined => {
    const handle = resolvedHandles.get(sessionId);
    if (handle === undefined) return undefined;
    const updatedAt = viewUpdatedAt.get(handle.runId);
    if (updatedAt === undefined || Date.now() - updatedAt > maxAgeMs) return undefined;
    return views.get(handle.runId)?.record;
  };

  return {
    adopt,
    beginLocalFeed,
    cas,
    close: closeIo,
    confirmedSeek,
    createLineWriter,
    endLocalFeed,
    enqueue,
    fenceStream,
    invalidateLocalFeed,
    load,
    open: openHandle,
    peekRecord,
    post,
    prepareLocalFeed,
    publishedThrough,
    readStream,
    topic,
    write,
  };
}

export type RunIo = ReturnType<typeof createRunIo>;

export type QueueMessageHandler = (
  message: unknown,
  meta: { readonly invocationStartedAt?: number; readonly deliveryCount?: number },
) => Promise<unknown>;

export const queuePrefixOf = (topic: string) => topic.slice(0, topic.length - "session".length);

export async function resolveBareWakeFromRun(
  world: WorldPort,
  message: unknown,
): Promise<WakeInput | undefined> {
  if (typeof message !== "object" || message === null) return undefined;
  const runId = (message as { readonly runId?: unknown }).runId;
  if (typeof runId !== "string" || runId.length === 0) return undefined;
  const run = await world.runs.get(runId, { resolveData: "none" }).catch(() => undefined);
  const token = run?.startHook?.token;
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) return undefined;
  const sessionId = token.slice(TOKEN_PREFIX.length);
  if (sessionId.length === 0) return undefined;
  const rawRoute = run?.executionContext?.route;
  const route =
    Array.isArray(rawRoute) && rawRoute.every((step): step is string => typeof step === "string")
      ? rawRoute
      : undefined;
  return {
    eve: 1,
    reason: "backstop",
    sessionId,
    ...(route !== undefined && route.length > 0 && { route }),
  };
}

export interface WorldTransferSeedOptions {
  readonly actorName?: string;
  readonly now?: number;
  readonly queueNamespace?: string;
}

export interface WorldTransferSeedResult {
  readonly runId: string;
  readonly sessionId: string;
  readonly status: "seeded" | "already-seeded";
}

export async function seedWorldActorFromTransferState(
  world: WorldPort,
  sessionId: string,
  transferState: SessionTransferState,
  options: WorldTransferSeedOptions = {},
): Promise<WorldTransferSeedResult> {
  const specVersion = requireFencedWorld(world);
  const io = createRunIo(
    {
      world,
      ...(options.queueNamespace !== undefined && { queueNamespace: options.queueNamespace }),
    },
    specVersion,
  );
  const handle = await io.open(sessionId, true);
  if (handle === undefined) {
    throw new Error(`Could not open WorldActor run for session "${sessionId}".`);
  }

  const session = transferState.sessionState.snapshot.session;
  const continuationToken = session.continuationToken || `actor:${sessionId}`;
  const contextSlice = splitSessionContext(transferState.serializedContext);
  const harnessState: Record<string, unknown> | undefined =
    session.sandboxState !== undefined
      ? { ...contextSlice.harnessState, [PERSISTED_SANDBOX_STATE_KEY]: session.sandboxState }
      : contextSlice.harnessState !== undefined
        ? { ...contextSlice.harnessState }
        : undefined;

  const historyChunkIds =
    transferState.history.length > 0
      ? await saveHistoryChunks(handle.chunks, sessionId, transferState.history)
      : [];

  const now = options.now ?? Date.now();
  const outcome = await io.cas(handle, (existing) => {
    if (existing !== undefined) {
      return { kind: "done", result: "already-seeded" as const };
    }
    const base = createInitialSessionRecord(sessionId, now, {
      ...(options.actorName !== undefined && { actorName: options.actorName }),
      ...(session.rootSessionId !== undefined && { rootSessionId: session.rootSessionId }),
    });
    const record: WorldSessionRecord = {
      ...base,
      continuationToken,
      compaction: session.compaction ?? {},
      historyChunkIds,
      ...(session.outputSchema !== undefined && { outputSchema: session.outputSchema }),
      ...(session.state !== undefined && { state: session.state }),
      ...(transferState.admittedDeliveryKeys.length > 0 && {
        deliveredIds: [...transferState.admittedDeliveryKeys],
      }),
      ...(contextSlice.auth !== undefined && { auth: contextSlice.auth }),
      ...(harnessState !== undefined && { harnessState }),
      ...(contextSlice.reactions !== undefined && { reactions: contextSlice.reactions }),
      ...(contextSlice.userState !== undefined && { userState: contextSlice.userState }),
    };
    return { kind: "write", record, result: "seeded" as const };
  });

  if (continuationToken !== `actor:${sessionId}`) {
    try {
      await world.events.create(
        handle.runId,
        {
          correlationId: `hook_cont_${ulid()}`,
          eventData: {
            force: true,
            token: `${CONTINUATION_TOKEN_PREFIX}${continuationToken}`,
          },
          eventType: "hook_created",
          specVersion,
        },
        { inBand: false },
      );
    } catch (error) {
      if (!errorNamed(error, "HookConflictError")) throw error;
    }
  }

  return {
    runId: handle.runId,
    sessionId,
    status: outcome.result,
  };
}

export async function resolveWorldContinuationSessionId(
  world: WorldPort,
  continuationToken: string,
): Promise<string | undefined> {
  const hook = await world.hooks
    .getByToken(`${CONTINUATION_TOKEN_PREFIX}${continuationToken}`)
    .catch((error: unknown) => {
      if (errorNamed(error, "HookNotFoundError")) return undefined;
      throw error;
    });
  if (hook === undefined) return undefined;
  const run = await world.runs.get(hook.runId, { resolveData: "none" }).catch(() => undefined);
  const token = run?.startHook?.token;
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX)) return undefined;
  const sessionId = token.slice(TOKEN_PREFIX.length);
  return sessionId.length > 0 ? sessionId : undefined;
}

export function httpQueueHandler(
  world: WorldPort,
  prefix: string,
  handler: QueueMessageHandler,
): (request: Request) => Promise<Response> {
  if (typeof world.createQueueHandler !== "function") {
    throw new Error(
      "WorldActor handleQueue() needs a World that implements createQueueHandler(prefix, handler) from the @workflow/world >= 5.4.2 Queue interface, and this World does not. Receive queue deliveries yourself and pass each message to handleQueueMessage(message, meta) instead.",
    );
  }
  return world.createQueueHandler(prefix, handler);
}

const queueSlots = () =>
  eveGlobal(
    "eve.world-queue-handlers",
    () => new WeakMap<object, Map<string, { current: QueueMessageHandler }>>(),
  );

export function registerWorldQueueHandler(
  world: WorldPort,
  prefix: string,
  handler: QueueMessageHandler,
): boolean {
  if (world.registerHandler === undefined) return false;
  const slots = queueSlots();
  let byPrefix = slots.get(world);
  if (byPrefix === undefined) slots.set(world, (byPrefix = new Map()));
  const slot = byPrefix.get(prefix);
  if (slot !== undefined) {
    slot.current = handler;
    return true;
  }
  const fresh = { current: handler };
  byPrefix.set(prefix, fresh);
  world.registerHandler(
    prefix,
    httpQueueHandler(world, prefix, (message, meta) => fresh.current(message, meta)),
  );
  return true;
}
