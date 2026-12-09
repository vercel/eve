import type { SessionLineStore } from "#execution/session-line-store.js";
import type { SessionStorage } from "./storage.js";

export interface StoredLineStore extends SessionLineStore {
  open(sessionId: string): WritableStream<Uint8Array>;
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

const encode = (chunk: Uint8Array): string => Buffer.from(chunk).toString("base64");
const decode = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "base64"));

function wakeAll(waiters: Set<() => void>): void {
  for (const resolve of waiters) resolve();
  waiters.clear();
}

function fail(message: string, name: string): never {
  throw Object.assign(new Error(message), { name });
}

export function createStoredLineStore(storage: SessionStorage): StoredLineStore {
  const live = new Map<string, Tail>();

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
