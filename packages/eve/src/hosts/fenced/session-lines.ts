import type { SessionLineStore } from "#execution/session-line-store.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { createEventReader } from "#protocol/session-lines.js";
import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
import { parseSessionRecord, sessionStorageKey, type SessionRecord } from "./session-record.js";
import type { SessionStorage } from "./storage.js";

export interface StoredEventStreamOptions {
  readonly follow?: boolean;
  readonly startIndex?: number;
  readonly signal?: AbortSignal;
}

export interface StoredLineStore extends SessionLineStore {
  open(sessionId: string): WritableStream<Uint8Array>;
  prepare(sessionId: string): Promise<void>;
  append(sessionId: string, chunk: Uint8Array): Promise<void>;
  appendActive(sessionId: string, chunk: Uint8Array): Promise<boolean>;
  close(sessionId: string): Promise<void>;
  drain(record: SessionRecord): Promise<void>;
  emitProgress(sessionId: string, events: readonly SessionEvent[]): void;
  expire(sessionId: string): Promise<void>;
  has(sessionId: string): Promise<boolean>;
  onProgress(sessionId: string, listener: ProgressListener): () => void;
}

type ProgressListener = (after: number, events: readonly SessionEvent[]) => void;

interface Tail {
  count: number;
  closed: boolean;
  ended: boolean;
  expired: boolean;
  failure?: { readonly reason: unknown };
  readonly listeners: Set<ProgressListener>;
  readonly waiters: Set<() => void>;
}

const newTail = (): Tail => ({
  closed: false,
  count: 0,
  ended: false,
  expired: false,
  listeners: new Set(),
  waiters: new Set(),
});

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
  for (const { seq, encoded } of record.pendingLines ?? []) {
    const key = chunkKey(sessionId, seq);
    if ((await storage.cas(key, null, encoded)).ok) continue;
    if ((await storage.get(key))?.value !== encoded) {
      throw new Error(
        `Session "${sessionId}" already stores a different line at sequence ${seq}; refusing to drop committed line ${seq}.`,
      );
    }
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

export function createStoredLineStore(storage: SessionStorage): StoredLineStore {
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

  const written = async (tail: Tail, key: string, value: string): Promise<void> => {
    try {
      if (!(await storage.cas(key, null, value)).ok)
        throw new Error(`Session line "${key}" was already written.`);
    } catch (reason) {
      tail.failure = { reason };
      wakeAll(tail.waiters);
      throw reason;
    }
  };

  const drain = async (record: SessionRecord): Promise<void> => {
    const { sessionId } = record;
    await drainPendingLines(storage, sessionId, record);
    const tail = live.get(sessionId);
    if (tail === undefined || tail.expired) return;
    const count = Math.max(tail.count, record.nextLineSeq ?? 0);
    const closed = tail.closed || record.linesClosed === true;
    if (count === tail.count && closed === tail.closed) return;
    tail.count = count;
    tail.closed = closed;
    wakeAll(tail.waiters);
  };

  const recover = async (sessionId: string): Promise<SessionRecord | undefined> => {
    const entry = await storage.get(sessionStorageKey(sessionId));
    if (entry === undefined) return undefined;
    const record = parseSessionRecord(entry.value);
    if (record.nextLineSeq === undefined) return undefined;
    await drain(record);
    return record;
  };

  const ensureLive = async (sessionId: string): Promise<Tail> => {
    const existing = live.get(sessionId);
    if (existing !== undefined) return existing;
    const tail = newTail();
    live.set(sessionId, tail);
    try {
      if ((await recover(sessionId)) === undefined) {
        const keys = await storage.list(linesPrefix(sessionId));
        tail.closed ||= keys.includes(closedKey(sessionId));
        tail.count = Math.max(tail.count, nextSeqOf(keys, sessionId));
      }
      return tail;
    } catch (error) {
      live.delete(sessionId);
      throw error;
    }
  };

  const stored = async (sessionId: string): Promise<Tail | undefined> => {
    const record = await recover(sessionId);
    if (record !== undefined) {
      return { ...newTail(), closed: true, count: record.nextLineSeq ?? 0 };
    }
    const keys = await storage.list(linesPrefix(sessionId));
    if (keys.length === 0) return undefined;
    return { ...newTail(), closed: true, count: nextSeqOf(keys, sessionId) };
  };

  const tailOf = async (sessionId: string): Promise<Tail> => {
    const local = live.get(sessionId);
    if (local?.expired) fail(`Session "${sessionId}" has expired.`, "StreamExpiredError");
    if (local !== undefined) {
      await recover(sessionId);
      return local;
    }
    return (
      (await stored(sessionId)) ??
      fail(`Session "${sessionId}" has no stream here.`, "WorkflowRunNotFoundError")
    );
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
          tail.count += 1;
          wakeAll(tail.waiters);
          return true;
        }
        const keys = await storage.list(linesPrefix(sessionId));
        tail.count = nextSeqOf(keys, sessionId);
        if (keys.includes(closedKey(sessionId))) {
          tail.closed = tail.ended = true;
          wakeAll(tail.waiters);
          return false;
        }
      }
      throw new Error(`Failed to append session line for "${sessionId}" after 16 CAS retries.`);
    } catch (reason) {
      tail.failure = { reason };
      wakeAll(tail.waiters);
      throw reason;
    }
  };

  return {
    drain,
    emitProgress(sessionId, events) {
      const tail = live.get(sessionId);
      if (tail === undefined || tail.closed || tail.expired || events.length === 0) return;
      for (const listener of tail.listeners) listener(tail.count, events);
    },
    onProgress(sessionId, listener) {
      const tail = live.get(sessionId);
      tail?.listeners.add(listener);
      return () => tail?.listeners.delete(listener);
    },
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
          tail.failure = { reason };
          wakeAll(tail.waiters);
          throw reason;
        }
        tail.closed = true;
        wakeAll(tail.waiters);
      }),
    prepare: (sessionId) =>
      serialized(sessionId, () => ensureLive(sessionId).then(() => undefined)),
    has: async (sessionId) => live.has(sessionId) || (await stored(sessionId)) !== undefined,
    async expire(sessionId) {
      const tail = live.get(sessionId);
      if (tail !== undefined) {
        tail.closed = tail.ended = tail.expired = true;
        wakeAll(tail.waiters);
      }
      for (const key of await storage.list(linesPrefix(sessionId))) await storage.delete(key);
    },
    assertReadable: async (sessionId) => void (await tailOf(sessionId)),
    tail: async (sessionId) => (await tailOf(sessionId)).count - 1,
    tailInfo: async (sessionId) => ({ tailIndex: (await tailOf(sessionId)).count - 1 }),
    open(sessionId) {
      if (live.has(sessionId)) throw new Error(`Session "${sessionId}" already has a stream.`);
      const tail = newTail();
      live.set(sessionId, tail);
      return new WritableStream<Uint8Array>({
        write: (chunk) =>
          serialized(sessionId, async () => {
            if (!tail.ended && endsSession(chunk)) tail.ended = true;
            await written(tail, chunkKey(sessionId, tail.count), encode(chunk));
            tail.count += 1;
            wakeAll(tail.waiters);
          }),
        close: () =>
          serialized(sessionId, async () => {
            await written(tail, closedKey(sessionId), "closed");
            tail.closed = tail.ended = true;
            wakeAll(tail.waiters);
          }),
      });
    },
    readable(sessionId, startIndex = 0) {
      if (live.get(sessionId)?.expired === true)
        fail(`Session "${sessionId}" has expired.`, "StreamExpiredError");
      let reading: Promise<Tail> | undefined;
      let current: Tail | undefined;
      let next: number | undefined;
      let cancelled = false;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const tail = (current = await (reading ??= tailOf(sessionId)));
          next ??= startIndex < 0 ? Math.max(0, tail.count + startIndex) : startIndex;
          while (!cancelled && !tail.expired) {
            if (next < tail.count) {
              const entry = await storage.get(chunkKey(sessionId, next));
              if (entry === undefined) break;
              next += 1;
              return controller.enqueue(decode(entry.value));
            }
            if (tail.closed) break;
            if (tail.failure !== undefined) throw tail.failure.reason;
            await new Promise<void>((resolve) => tail.waiters.add(resolve));
          }
          if (!cancelled) controller.close();
        },
        cancel() {
          cancelled = true;
          if (current !== undefined) wakeAll(current.waiters);
        },
      });
    },
  };
}

export async function* streamStoredEvents(
  lines: StoredLineStore,
  sessionId: string,
  options: StoredEventStreamOptions = {},
): AsyncGenerator<SessionStreamEvent, void, undefined> {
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

  const progress: { readonly after: number; readonly events: readonly SessionEvent[] }[] = [];
  let arrived: (() => void) | undefined;
  const unsubscribe = follow
    ? lines.onProgress(sessionId, (after, events) => {
        progress.push({ after, events });
        arrived?.();
      })
    : undefined;
  const reader = lines.readable(sessionId, startIndex).getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  const eventReader = createEventReader();
  try {
    let position = startIndex;
    let progressIndex = 1;
    let reading: ReturnType<typeof reader.read> | undefined;
    while (!signal?.aborted) {
      while (progress[0] !== undefined && progress[0].after <= position) {
        for (const event of progress.shift()!.events) {
          for (const emitted of eventReader.read({ progress: event }, position - 1)) {
            yield {
              ...emitted,
              meta: { ...emitted.meta, position: { index: progressIndex++, line: position - 1 } },
            } as SessionStreamEvent;
          }
        }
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
        if (isStoredLine(parsed)) {
          const emitted = eventReader.read(parsed, position);
          progressIndex = Math.max(1, emitted.length);
          yield* emitted;
        }
        if (!follow && tailIndex !== undefined && position >= tailIndex) return;
        position += 1;
      }
    }
  } finally {
    unsubscribe?.();
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
