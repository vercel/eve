import type { SessionLineStore } from "#shared/session-line-store.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import {
  isStoredLine,
  type StoredLine,
  type LiveProgress,
} from "#protocol/session-events/envelope.js";
import { createEventReader } from "#protocol/session-lines.js";
import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import { parseSessionRecord, sessionStorageKey, type SessionRecord } from "./session-record.js";
import type { SessionStorage } from "./storage.js";

export interface StoredEventStreamOptions {
  readonly follow?: boolean;
  readonly startIndex?: number;
  readonly signal?: AbortSignal;
}

export interface StagedLineProgress {
  readonly after: number;
  readonly events: readonly SessionEvent[];
}

export interface ActorLineStore extends SessionLineStore {
  prepare(sessionId: string): Promise<void>;
  drain(record: SessionRecord, progress?: readonly StagedLineProgress[]): Promise<void>;
  emitProgress(sessionId: string, events: readonly SessionEvent[], after?: number): void;
  has(sessionId: string): Promise<boolean>;
  hasLiveReaders?(sessionId: string): boolean;
  onProgress(sessionId: string, listener: ProgressListener, startIndex?: number): () => void;
  refresh(sessionId: string): Promise<void>;
}

export interface StoredLineStore extends ActorLineStore {
  open(sessionId: string): WritableStream<Uint8Array>;
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  appendActive(sessionId: string, chunk: Uint8Array): Promise<boolean>;
  close(sessionId: string): Promise<void>;
  expire(sessionId: string): Promise<void>;
  isExpired(sessionId: string): boolean;
}

type ProgressListener = (after: number, events: readonly SessionEvent[]) => void;

const DRAIN_CONCURRENCY = 16;
const READ_BATCH_SIZE = 16;
const MAX_CACHED_LINES = 256;
const MAX_CACHED_PROGRESS = 256;
const MAX_LIVE_TAILS = 512;

interface Tail {
  count: number;
  closed: boolean;
  ended: boolean;
  expired: boolean;
  recoverThrough?: number;
  refreshQueued?: Promise<void>;
  readers: number;
  failure?: { readonly reason: unknown };
  readonly cache: Map<number, string>;
  readonly progress: StagedLineProgress[];
  readonly listeners: Set<ProgressListener>;
  readonly waiters: Set<() => void>;
}

const newTail = (): Tail => ({
  cache: new Map(),
  closed: false,
  count: 0,
  ended: false,
  expired: false,
  listeners: new Set(),
  progress: [],
  readers: 0,
  waiters: new Set(),
});

function recordProgress(tail: Tail, after: number, events: readonly SessionEvent[]): void {
  if (events.length === 0) return;
  tail.progress.push({ after, events });
  if (tail.progress.length > MAX_CACHED_PROGRESS) {
    tail.progress.splice(0, tail.progress.length - MAX_CACHED_PROGRESS);
  }
}

const lineDecoder = new TextDecoder();

function endsSession(chunk: Uint8Array): boolean {
  const text = lineDecoder.decode(chunk);
  if (!text.includes('"session.ended"')) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      isStoredLine(parsed) &&
      "facts" in parsed &&
      parsed.facts.some(
        (fact) =>
          fact !== null &&
          typeof fact === "object" &&
          (fact as { readonly type?: unknown }).type === "session.ended",
      )
    );
  } catch {
    return false;
  }
}

function cacheLine(tail: Tail, seq: number, encoded: string): void {
  tail.cache.delete(seq);
  tail.cache.set(seq, encoded);
  if (tail.cache.size > MAX_CACHED_LINES) {
    tail.cache.delete(tail.cache.keys().next().value!);
  }
}

function cachePending(tail: Tail, pending: SessionRecord["pendingLines"]): void {
  if (pending !== undefined) {
    for (const { seq, encoded } of pending) cacheLine(tail, seq, encoded);
  }
}

const LINES_KEY_PREFIX = "lines:";
const linesPrefix = (sessionId: string) => `${LINES_KEY_PREFIX}${sessionId}/`;
const chunksPrefix = (sessionId: string) => `${linesPrefix(sessionId)}c/`;
const chunkKey = (sessionId: string, index: number) =>
  `${chunksPrefix(sessionId)}${String(index).padStart(12, "0")}`;
const closedKey = (sessionId: string) => `${linesPrefix(sessionId)}closed`;

const nextSeqOf = (keys: readonly string[], sessionId: string): number => {
  const prefix = chunksPrefix(sessionId);
  return keys.reduce((next, key) => {
    const seq = key.startsWith(prefix) ? Number(key.slice(prefix.length)) : Number.NaN;
    return Number.isSafeInteger(seq) ? Math.max(next, seq + 1) : next;
  }, 0);
};

export async function storedLineCount(storage: SessionStorage, sessionId: string): Promise<number> {
  return nextSeqOf(await storage.list(chunksPrefix(sessionId)), sessionId);
}

export async function drainPendingLines(
  storage: SessionStorage,
  sessionId: string,
  record: SessionRecord,
): Promise<void> {
  const pending = record.pendingLines ?? [];
  let remaining = pending;
  if (typeof storage.casMany === "function" && pending.length > 1) {
    const results = await storage.casMany(
      pending.map(({ seq, encoded }) => ({
        expectedVersion: null,
        key: chunkKey(sessionId, seq),
        value: encoded,
      })),
    );
    remaining = pending.filter((_, index) => results[index]?.ok !== true);
  }

  for (let start = 0; start < remaining.length; start += DRAIN_CONCURRENCY) {
    await Promise.all(
      remaining.slice(start, start + DRAIN_CONCURRENCY).map(async ({ seq, encoded }) => {
        const key = chunkKey(sessionId, seq);
        if ((await storage.cas(key, null, encoded)).ok) return;
        if ((await storage.get(key))?.value !== encoded) {
          throw new Error(
            `Session "${sessionId}" already stores a different line at sequence ${seq}; refusing to drop committed line ${seq}.`,
          );
        }
      }),
    );
  }
  if (record.linesClosed === true) await storage.cas(closedKey(sessionId), null, "closed");
}

const encode = (chunk: Uint8Array): string => bytesToBase64(chunk);
const decode = (value: string): Uint8Array => base64ToBytes(value);

function wakeAll(waiters: Set<() => void>): void {
  for (const resolve of waiters) resolve();
  waiters.clear();
}

function fail(message: string, name: string): never {
  throw Object.assign(new Error(message), { name });
}

function createLineState(storage: SessionStorage) {
  const live = new Map<string, Tail>();
  const queues = new Map<string, Promise<unknown>>();

  const serialized = <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
    const prev = queues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(run);
    const tracked = next
      .catch(() => undefined)
      .finally(() => {
        if (queues.get(sessionId) === tracked) queues.delete(sessionId);
      });
    queues.set(sessionId, tracked);
    return next;
  };

  const advance = (tail: Tail, count: number, closed: boolean) => {
    const nextCount = Math.max(tail.count, count);
    const nextClosed = tail.closed || closed;
    if (nextCount === tail.count && nextClosed === tail.closed) return;
    tail.count = nextCount;
    tail.closed = nextClosed;
    if (nextClosed) tail.ended = true;
    wakeAll(tail.waiters);
  };

  const syncFromKeys = async (sessionId: string, tail: Tail) => {
    const keys = await storage.list(linesPrefix(sessionId));
    advance(tail, nextSeqOf(keys, sessionId), keys.includes(closedKey(sessionId)));
  };

  const touchLive = (sessionId: string, tail: Tail) => {
    live.delete(sessionId);
    live.set(sessionId, tail);
    if (live.size <= MAX_LIVE_TAILS) return;
    for (const [id, candidate] of live) {
      if (live.size <= MAX_LIVE_TAILS) break;
      if (
        id !== sessionId &&
        candidate.readers === 0 &&
        candidate.listeners.size === 0 &&
        candidate.waiters.size === 0
      ) {
        live.delete(id);
      }
    }
  };

  const drainInto = async (
    record: SessionRecord,
    progress: readonly StagedLineProgress[] | undefined,
    createLive: boolean,
  ): Promise<void> => {
    const { linesClosed, nextLineSeq, pendingLines, sessionId } = record;
    if (pendingLines?.length || linesClosed === true) {
      try {
        await drainPendingLines(storage, sessionId, record);
      } catch (error) {
        const existing = live.get(sessionId);
        if (existing !== undefined)
          existing.recoverThrough = Math.max(existing.recoverThrough ?? 0, nextLineSeq ?? 0);
        throw error;
      }
    }
    let tail = live.get(sessionId);
    if (tail?.expired === true) return;
    if (tail === undefined) {
      if (!createLive || nextLineSeq === undefined) return;
      tail = newTail();
    }
    touchLive(sessionId, tail);
    if (tail.recoverThrough !== undefined && (nextLineSeq ?? 0) >= tail.recoverThrough)
      tail.recoverThrough = undefined;
    cachePending(tail, pendingLines);
    if (progress !== undefined && !tail.closed) {
      for (const { after, events } of progress) {
        if (events.length === 0) continue;
        recordProgress(tail, after, events);
        for (const listener of tail.listeners) listener(after, events);
      }
    }
    advance(tail, nextLineSeq ?? 0, linesClosed === true);
  };

  const drain = (record: SessionRecord, progress?: readonly StagedLineProgress[]): Promise<void> =>
    drainInto(record, progress, true);

  const recover = async (sessionId: string): Promise<SessionRecord | undefined> => {
    const entry = await storage.get(sessionStorageKey(sessionId));
    if (entry === undefined) return undefined;
    const record = parseSessionRecord(entry.value);
    const { linesClosed, nextLineSeq, pendingLines } = record;
    if (nextLineSeq === undefined) return undefined;
    const tail = live.get(sessionId);
    if (
      tail !== undefined &&
      tail.recoverThrough === undefined &&
      tail.count >= nextLineSeq &&
      (!linesClosed || tail.closed) &&
      (pendingLines === undefined ||
        pendingLines.every(({ seq, encoded }) => tail.cache.get(seq) === encoded))
    )
      return record;
    await drainInto(record, undefined, false);
    return record;
  };

  const ensureLive = async (sessionId: string): Promise<Tail> => {
    const existing = live.get(sessionId);
    if (existing !== undefined) {
      touchLive(sessionId, existing);
      if (existing.recoverThrough !== undefined) await recover(sessionId);
      return existing;
    }
    const tail = newTail();
    touchLive(sessionId, tail);
    try {
      if ((await recover(sessionId)) === undefined) await syncFromKeys(sessionId, tail);
      return tail;
    } catch (error) {
      live.delete(sessionId);
      throw error;
    }
  };

  const stored = async (sessionId: string): Promise<Tail | undefined> => {
    const record = await recover(sessionId);
    if (record !== undefined) {
      const tail: Tail = { ...newTail(), closed: true, count: record.nextLineSeq ?? 0 };
      cachePending(tail, record.pendingLines);
      return tail;
    }
    const keys = await storage.list(linesPrefix(sessionId));
    if (keys.length === 0) return undefined;
    return { ...newTail(), closed: true, count: nextSeqOf(keys, sessionId) };
  };

  const tailOf = async (sessionId: string, sync = true): Promise<Tail> => {
    const local = live.get(sessionId);
    if (local?.expired) fail(`Session "${sessionId}" has expired.`, "StreamExpiredError");
    if (local !== undefined) {
      if (sync || local.recoverThrough !== undefined) await recover(sessionId);
      return local;
    }
    return (
      (await stored(sessionId)) ??
      fail(`Session "${sessionId}" has no stream here.`, "WorkflowRunNotFoundError")
    );
  };

  const lines: ActorLineStore = {
    drain,
    emitProgress(sessionId, events, after) {
      const tail = live.get(sessionId);
      if (tail === undefined || tail.closed || tail.expired || events.length === 0) return;
      const position = after ?? tail.count;
      recordProgress(tail, position, events);
      for (const listener of tail.listeners) listener(position, events);
    },
    onProgress(sessionId, listener, startIndex = 0) {
      const tail = live.get(sessionId);
      if (tail !== undefined) {
        for (const entry of tail.progress) {
          if (entry.after > startIndex) listener(entry.after, entry.events);
        }
        tail.listeners.add(listener);
      }
      return () => tail?.listeners.delete(listener);
    },
    prepare: (sessionId) =>
      serialized(sessionId, () => ensureLive(sessionId).then(() => undefined)),
    refresh(sessionId) {
      const tail = live.get(sessionId);
      if (!tail || tail.expired) return Promise.resolve();
      return (tail.refreshQueued ??= serialized(sessionId, async () => {
        tail.refreshQueued = undefined;
        if (live.get(sessionId) !== tail || tail.expired) return;
        if ((await recover(sessionId)) === undefined) await syncFromKeys(sessionId, tail);
      }));
    },
    has: async (sessionId) => live.has(sessionId) || (await stored(sessionId)) !== undefined,
    hasLiveReaders(sessionId) {
      const tail = live.get(sessionId);
      return (
        tail !== undefined && (tail.readers > 0 || tail.listeners.size > 0 || tail.waiters.size > 0)
      );
    },
    assertReadable: async (sessionId) => void (await tailOf(sessionId)),
    tail: async (sessionId) => (await tailOf(sessionId)).count - 1,
    tailInfo: async (sessionId) => ({ tailIndex: (await tailOf(sessionId)).count - 1 }),
    readable(sessionId, startIndex = 0) {
      if (live.get(sessionId)?.expired === true)
        fail(`Session "${sessionId}" has expired.`, "StreamExpiredError");
      let reading: Promise<Tail> | undefined;
      let current: Tail | undefined;
      let pinned = false;
      let released = false;
      let next: number | undefined;
      let cancelled = false;
      let syncedOpenTail = false;
      const prefetched: Uint8Array[] = [];
      const releaseReader = () => {
        if (released || !pinned || current === undefined) return;
        released = true;
        current.readers = Math.max(0, current.readers - 1);
      };
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const tail = (current = await (reading ??= tailOf(sessionId, false)));
          if (!pinned) {
            pinned = true;
            tail.readers += 1;
          }
          next ??= startIndex < 0 ? Math.max(0, tail.count + startIndex) : startIndex;
          try {
            while (!cancelled && !tail.expired) {
              if (prefetched.length > 0) {
                return controller.enqueue(prefetched.shift()!);
              }
              if (next < tail.count) {
                const cached = tail.cache.get(next);
                if (cached !== undefined) {
                  next += 1;
                  return controller.enqueue(decode(cached));
                }
                const batch: ReturnType<SessionStorage["get"]>[] = [];
                for (
                  let end = Math.min(tail.count, next + READ_BATCH_SIZE);
                  next + batch.length < end;
                ) {
                  batch.push(storage.get(chunkKey(sessionId, next + batch.length)));
                }
                for (const entry of await Promise.all(batch)) {
                  if (entry === undefined) break;
                  cacheLine(tail, next, entry.value);
                  prefetched.push(decode(entry.value));
                  next += 1;
                }
                if (prefetched.length === 0) {
                  if (tail.closed) break;
                  await recover(sessionId).catch(() => undefined);
                  if (tail.cache.has(next)) continue;
                  await new Promise<void>((resolve) => tail.waiters.add(resolve));
                  continue;
                }
                return controller.enqueue(prefetched.shift()!);
              }
              if (tail.closed) break;
              if (tail.failure !== undefined) throw tail.failure.reason;
              if (!syncedOpenTail) {
                syncedOpenTail = true;
                const prevCount = tail.count;
                const prevClosed = tail.closed;
                if ((await recover(sessionId)) === undefined) await syncFromKeys(sessionId, tail);
                if (tail.count > prevCount || tail.closed !== prevClosed) continue;
              }
              await new Promise<void>((resolve) => tail.waiters.add(resolve));
            }
            releaseReader();
            if (!cancelled) controller.close();
          } catch (error) {
            releaseReader();
            throw error;
          }
        },
        cancel() {
          cancelled = true;
          releaseReader();
          if (current !== undefined) wakeAll(current.waiters);
        },
      });
    },
  };
  return { lines, live, serialized, advance, syncFromKeys, ensureLive };
}

export function createActorLineStore(storage: SessionStorage): ActorLineStore {
  return createLineState(storage).lines;
}

export function createStoredLineStore(storage: SessionStorage): StoredLineStore {
  const { lines, live, serialized, advance, syncFromKeys, ensureLive } = createLineState(storage);
  const failTail = (tail: Tail, reason: unknown): never => {
    tail.failure = { reason };
    wakeAll(tail.waiters);
    throw reason;
  };

  const written = async (tail: Tail, key: string, value: string): Promise<void> => {
    try {
      if (!(await storage.cas(key, null, value)).ok)
        throw new Error(`Session line "${key}" was already written.`);
    } catch (reason) {
      failTail(tail, reason);
    }
  };

  const appendToTail = async (
    sessionId: string,
    tail: Tail,
    chunk: Uint8Array,
  ): Promise<boolean> => {
    const encoded = encode(chunk);
    try {
      for (let attempt = 0; attempt < 16; attempt += 1) {
        if ((await storage.cas(chunkKey(sessionId, tail.count), null, encoded)).ok) {
          cacheLine(tail, tail.count, encoded);
          advance(tail, tail.count + 1, false);
          return true;
        }
        await syncFromKeys(sessionId, tail);
        if (tail.closed) return false;
      }
      throw new Error(`Failed to append session line for "${sessionId}" after 16 CAS retries.`);
    } catch (reason) {
      return failTail(tail, reason);
    }
  };

  return {
    ...lines,
    append: (sessionId, chunk) =>
      serialized(sessionId, async () => {
        const tail = await ensureLive(sessionId);
        if (tail.closed || tail.expired) return;
        await appendToTail(sessionId, tail, chunk);
      }),
    appendActive: (sessionId, chunk) =>
      serialized(sessionId, async () => {
        const tail = live.get(sessionId);
        if (tail === undefined || tail.closed || tail.ended || tail.expired) return false;
        return await appendToTail(sessionId, tail, chunk);
      }),
    close: (sessionId) =>
      serialized(sessionId, async () => {
        const tail = await ensureLive(sessionId);
        if (tail.closed) return;
        try {
          await storage.cas(closedKey(sessionId), null, "closed");
        } catch (reason) {
          failTail(tail, reason);
        }
        tail.closed = tail.ended = true;
        wakeAll(tail.waiters);
      }),
    async expire(sessionId) {
      const tail = live.get(sessionId);
      if (tail !== undefined) {
        tail.cache.clear();
        tail.progress.length = 0;
        tail.closed = tail.ended = tail.expired = true;
        wakeAll(tail.waiters);
      }
      for (const key of await storage.list(linesPrefix(sessionId))) await storage.delete(key);
    },
    isExpired: (sessionId) => live.get(sessionId)?.expired === true,
    open(sessionId) {
      if (live.has(sessionId)) throw new Error(`Session "${sessionId}" already has a stream.`);
      const tail = newTail();
      tail.readers += 1;
      let closedWriter = false;
      const releaseWriter = () => {
        if (closedWriter) return;
        closedWriter = true;
        tail.readers = Math.max(0, tail.readers - 1);
      };
      live.set(sessionId, tail);
      return new WritableStream<Uint8Array>({
        write: (chunk) =>
          serialized(sessionId, async () => {
            if (!tail.ended && endsSession(chunk)) tail.ended = true;
            const encoded = encode(chunk);
            await written(tail, chunkKey(sessionId, tail.count), encoded);
            cacheLine(tail, tail.count, encoded);
            tail.count += 1;
            wakeAll(tail.waiters);
          }),
        close: () =>
          serialized(sessionId, async () => {
            try {
              await written(tail, closedKey(sessionId), "closed");
              tail.closed = tail.ended = true;
              wakeAll(tail.waiters);
            } finally {
              releaseWriter();
            }
          }),
        abort() {
          releaseWriter();
        },
      });
    },
  };
}

type SubscribeSession = (sessionId: string, onNotify: () => void) => () => void;

export async function* streamStoredLines(
  lines: ActorLineStore,
  sessionId: string,
  options: StoredEventStreamOptions = {},
  subscribeSession?: SubscribeSession,
): AsyncGenerator<{ readonly line: StoredLine; readonly seq: number }, void, undefined> {
  const { follow = true, signal } = options;
  const requestedStartIndex = options.startIndex ?? 0;
  if (signal?.aborted) return;

  let tailIndex: number | undefined;
  let startIndex = requestedStartIndex;
  if (follow) {
    await lines.prepare(sessionId);
    if (signal?.aborted) return;
    if (requestedStartIndex < 0) {
      tailIndex = await lines.tail(sessionId);
      if (signal?.aborted) return;
      startIndex = tailIndex < 0 ? 0 : Math.max(0, tailIndex + 1 + requestedStartIndex);
    }
  } else {
    if (!(await lines.has(sessionId))) return;
    tailIndex = await lines.tail(sessionId);
    if (signal?.aborted || tailIndex < 0) return;
    if (requestedStartIndex < 0) startIndex = Math.max(0, tailIndex + 1 + requestedStartIndex);
    if (startIndex > tailIndex) return;
  }

  const progress: { readonly after: number; readonly line: LiveProgress }[] = [];
  let arrived: (() => void) | undefined;
  const wake = () => arrived?.();
  const unsubscribeProgress = follow
    ? lines.onProgress(
        sessionId,
        (after, events) => {
          for (const event of events) {
            progress.push({ after, line: { $eve: "progress", progress: event } });
          }
          wake();
        },
        startIndex,
      )
    : undefined;
  const unsubscribeExternal =
    follow && subscribeSession !== undefined
      ? subscribeSession(sessionId, () => {
          void lines.refresh(sessionId).then(wake, () => undefined);
        })
      : undefined;

  const reader = lines.readable(sessionId, startIndex).getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  try {
    let position = startIndex;
    let reading: ReturnType<typeof reader.read> | undefined;
    while (!signal?.aborted) {
      while (progress[0] !== undefined && progress[0].after <= position) {
        yield { line: progress.shift()!.line, seq: position - 1 };
      }
      reading ??= reader.read();
      const woken = new Promise<undefined>((resolve) => (arrived = () => resolve(undefined)));
      const next = await Promise.race([reading, woken]);
      arrived = undefined;
      if (next === undefined) continue;
      reading = undefined;
      const { done, value } = next;
      if (done || signal?.aborted) return;
      for (const raw of decoder.decode(value).split("\n")) {
        const trimmed = raw.trim();
        if (trimmed.length === 0) continue;
        const parsed: unknown = JSON.parse(trimmed);
        if (isStoredLine(parsed)) yield { line: parsed, seq: position };
        if (!follow && tailIndex !== undefined && position >= tailIndex) return;
        position += 1;
        while (progress[0] !== undefined && progress[0].after <= position) {
          yield { line: progress.shift()!.line, seq: position - 1 };
        }
      }
    }
  } finally {
    unsubscribeProgress?.();
    unsubscribeExternal?.();
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* streamStoredEvents(
  lines: ActorLineStore,
  sessionId: string,
  options?: StoredEventStreamOptions,
  subscribeSession?: SubscribeSession,
): AsyncGenerator<SessionStreamEvent, void, undefined> {
  const reader = createEventReader();
  for await (const { line, seq } of streamStoredLines(
    lines,
    sessionId,
    options,
    subscribeSession,
  )) {
    yield* reader.read(line, seq);
  }
}
