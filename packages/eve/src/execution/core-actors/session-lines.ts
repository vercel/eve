import type { SessionLineStore } from "#execution/session-line-store.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { createEventReader } from "#protocol/session-lines.js";
import { base64ToBytes, bytesToBase64 } from "#shared/bytes.js";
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
  close(sessionId: string): Promise<void>;
  expire(sessionId: string): Promise<void>;
  has(sessionId: string): Promise<boolean>;
}

interface Tail {
  count: number;
  closed: boolean;
  expired: boolean;
  failure?: { readonly reason: unknown };
  readonly waiters: Set<() => void>;
}

const LINES_KEY_PREFIX = "lines:";
const linesPrefix = (sessionId: string) => `${LINES_KEY_PREFIX}${sessionId}/`;
const chunksPrefix = (sessionId: string) => `${linesPrefix(sessionId)}c/`;
const chunkKey = (sessionId: string, index: number) =>
  `${chunksPrefix(sessionId)}${String(index).padStart(12, "0")}`;
const closedKey = (sessionId: string) => `${linesPrefix(sessionId)}closed`;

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

  const ensureLive = async (sessionId: string): Promise<Tail> => {
    const existing = live.get(sessionId);
    if (existing !== undefined) return existing;
    const keys = await storage.list(linesPrefix(sessionId));
    const prefix = chunksPrefix(sessionId);
    const tail: Tail = {
      closed: keys.includes(closedKey(sessionId)),
      count: keys.filter((key) => key.startsWith(prefix)).length,
      expired: false,
      waiters: new Set(),
    };
    live.set(sessionId, tail);
    return tail;
  };

  const stored = async (sessionId: string): Promise<Tail | undefined> => {
    const keys = await storage.list(linesPrefix(sessionId));
    if (keys.length === 0) return undefined;
    const prefix = chunksPrefix(sessionId);
    return {
      closed: true,
      count: keys.filter((key) => key.startsWith(prefix)).length,
      expired: false,
      waiters: new Set(),
    };
  };

  const tailOf = async (sessionId: string): Promise<Tail> => {
    const tail =
      live.get(sessionId) ??
      (await stored(sessionId)) ??
      fail(`Session "${sessionId}" has no stream here.`, "WorkflowRunNotFoundError");
    return tail.expired ? fail(`Session "${sessionId}" has expired.`, "StreamExpiredError") : tail;
  };

  return {
    append: (sessionId, chunk) =>
      serialized(sessionId, async () => {
        const tail = await ensureLive(sessionId);
        if (tail.closed || tail.expired) return;
        const encoded = encode(chunk);
        try {
          for (let attempt = 0; attempt < 16; attempt += 1) {
            if ((await storage.cas(chunkKey(sessionId, tail.count), null, encoded)).ok) {
              tail.count += 1;
              wakeAll(tail.waiters);
              return;
            }
            const keys = await storage.list(linesPrefix(sessionId));
            const prefix = chunksPrefix(sessionId);
            tail.count = keys.filter((key) => key.startsWith(prefix)).length;
            if (keys.includes(closedKey(sessionId))) {
              tail.closed = true;
              wakeAll(tail.waiters);
              return;
            }
          }
          throw new Error(`Failed to append session line for "${sessionId}" after 16 CAS retries.`);
        } catch (reason) {
          tail.failure = { reason };
          wakeAll(tail.waiters);
          throw reason;
        }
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
        tail.closed = tail.expired = true;
        wakeAll(tail.waiters);
      }
      for (const key of await storage.list(linesPrefix(sessionId))) await storage.delete(key);
    },
    assertReadable: async (sessionId) => void (await tailOf(sessionId)),
    tail: async (sessionId) => (await tailOf(sessionId)).count - 1,
    tailInfo: async (sessionId) => ({ tailIndex: (await tailOf(sessionId)).count - 1 }),
    open(sessionId) {
      if (live.has(sessionId)) throw new Error(`Session "${sessionId}" already has a stream.`);
      const tail: Tail = { closed: false, count: 0, expired: false, waiters: new Set() };
      live.set(sessionId, tail);
      return new WritableStream<Uint8Array>({
        async write(chunk) {
          await written(tail, chunkKey(sessionId, tail.count), encode(chunk));
          tail.count += 1;
          wakeAll(tail.waiters);
        },
        async close() {
          await written(tail, closedKey(sessionId), "closed");
          tail.closed = true;
          wakeAll(tail.waiters);
        },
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

  const reader = lines.readable(sessionId, startIndex).getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  const eventReader = createEventReader();
  try {
    let position = startIndex;
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done || signal?.aborted) return;
      for (const raw of decoder.decode(value).split("\n")) {
        const trimmed = raw.trim();
        if (trimmed.length === 0) continue;
        const parsed: unknown = JSON.parse(trimmed);
        if (isStoredLine(parsed)) yield* eventReader.read(parsed, position);
        if (!follow && tailIndex !== undefined && position >= tailIndex) return;
        position += 1;
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
