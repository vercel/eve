import type {
  DeliveryAddress,
  Durable,
  DurableEngine,
  EngineApp,
  InboxItem,
  SessionStartInput,
  SessionStatus,
} from "#execution/durable.js";
import { hookAddress } from "#execution/durable.js";
import { hostEngine } from "#execution/hosts.js";
import { canonicalAddress, type ClaimResult } from "#execution/session-inbox/source.js";
import type { SessionRecord } from "#execution/session/record.js";
import type { SessionStepCall } from "#execution/session/steps.js";
import {
  sessionSteps,
  storeDurable,
  type SessionStore,
  type StoreDurable,
  type StoreWakeOptions,
} from "#platform/engine.js";
import type { App } from "#runtime/app.js";
import { registerCleanup, type Lifetime } from "#runtime/lifetime.js";
import { registerSessionWaker } from "#runtime/start.js";
import { createUlid } from "#shared/ulid.js";

/** Context passed to each {@link SessionStorage} operation. */
export interface SessionStorageOptions {
  /**
   * Partition key for sharded stores (such as Durable Objects). Session data uses the `sessionId`;
   * address mappings use `"addresses"`. Flat stores (Redis, Postgres, IndexedDB, `localStorage`)
   * can ignore this field.
   */
  readonly shard: string;
}

/**
 * Minimal string key-value interface for running durable eve sessions on any store (`localStorage`,
 * IndexedDB, Cloudflare Durable Objects, Redis, Postgres, DynamoDB, etc.). eve owns all key
 * namespaces, address mapping, inbox ordering, deduplication, streaming, and large-blob storage.
 */
export interface SessionStorage {
  /** Returns the string stored at `key`, or `undefined` if absent. */
  get(
    key: string,
    options: SessionStorageOptions,
  ): string | undefined | Promise<string | undefined>;
  /** Stores `value` at `key`, overwriting any previous value. */
  set(key: string, value: string, options: SessionStorageOptions): void | Promise<void>;
  /** Removes `key` if present. */
  delete(key: string, options: SessionStorageOptions): void | Promise<void>;
  /**
   * Optional atomic create-if-absent for multi-replica stores (for example Redis `SET NX` or
   * Postgres `INSERT ... ON CONFLICT DO NOTHING`). Returns `true` if `key` was written, `false` if
   * it already existed. When omitted, eve falls back to `get` + `set`.
   */
  setIfAbsent?(
    key: string,
    value: string,
    options: SessionStorageOptions,
  ): boolean | Promise<boolean>;
  /**
   * Optional wake hook for serverless or multi-process hosts (for example a Durable Object alarm or
   * queue message). When `options.at` is given (epoch ms), wake at or after that time; otherwise
   * wake as soon as possible and call `wakeSession(sessionId)` from `eve:app`. Omit for in-process
   * runtimes (browsers, single-node servers), where eve wakes sessions automatically.
   */
  wake?(sessionId: string, options?: { readonly at?: number }): void | Promise<void>;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const STREAM_POLL_MS = 100;
const ADDRESS_SHARD: SessionStorageOptions = { shard: "addresses" };

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function scheduleTimer(at: number, fire: () => void): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (cancelled) return;
    const remaining = at - Date.now();
    if (remaining <= 0) {
      fire();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMEOUT_MS));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

export function createMemorySessionStorage(): SessionStorage {
  const kv = new Map<string, string>();
  return {
    async get(key) {
      return kv.get(key);
    },
    async set(key, value) {
      kv.set(key, value);
    },
    async delete(key) {
      kv.delete(key);
    },
    async setIfAbsent(key, value) {
      if (kv.has(key)) return false;
      kv.set(key, value);
      return true;
    },
  };
}

async function putIfAbsent(
  storage: SessionStorage,
  key: string,
  value: string,
  options: SessionStorageOptions,
): Promise<boolean> {
  if (storage.setIfAbsent !== undefined) {
    return await storage.setIfAbsent(key, value, options);
  }
  if ((await storage.get(key, options)) !== undefined) return false;
  await storage.set(key, value, options);
  return true;
}

export function storageToSessionStore(storage: SessionStorage): SessionStore {
  const streamListeners = new Map<string, Set<() => void>>();

  const notifyStream = (sessionId: string): void => {
    const listeners = streamListeners.get(sessionId);
    if (listeners === undefined) return;
    streamListeners.delete(sessionId);
    for (const listener of listeners) listener();
  };

  const waitStream = (sessionId: string): Promise<void> => {
    if (storage.wake !== undefined) {
      return new Promise((resolve) => {
        setTimeout(resolve, STREAM_POLL_MS);
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        streamListeners.get(sessionId)?.delete(done);
        resolve();
      };
      let listeners = streamListeners.get(sessionId);
      if (listeners === undefined) {
        listeners = new Set();
        streamListeners.set(sessionId, listeners);
      }
      listeners.add(done);
      const timer = setTimeout(done, STREAM_POLL_MS);
    });
  };

  return {
    async begin(start) {
      const opts: SessionStorageOptions = { shard: start.sessionId };
      const created = await putIfAbsent(
        storage,
        `s:${start.sessionId}:meta`,
        JSON.stringify(start),
        opts,
      );
      if (created) {
        await storage.set(`s:${start.sessionId}:status`, "running", opts);
      }
      return created;
    },
    async claim(sessionId, addresses, takeOver): Promise<ClaimResult> {
      const keys = addresses.map((address) => `addr:${canonicalAddress(address).key}`);
      if (!takeOver) {
        for (const key of keys) {
          const holder = await storage.get(key, ADDRESS_SHARD);
          if (holder !== undefined && holder !== sessionId) {
            return { claimed: false, heldBy: holder };
          }
        }
      }
      for (const key of keys) {
        if (takeOver) {
          await storage.set(key, sessionId, ADDRESS_SHARD);
          continue;
        }
        const claimed = await putIfAbsent(storage, key, sessionId, ADDRESS_SHARD);
        if (!claimed) {
          const holder = await storage.get(key, ADDRESS_SHARD);
          if (holder !== undefined && holder !== sessionId) {
            return { claimed: false, heldBy: holder };
          }
        }
      }
      return { claimed: true };
    },
    async sessionFor(address: DeliveryAddress) {
      return await storage.get(`addr:${canonicalAddress(address).key}`, ADDRESS_SHARD);
    },
    async enqueue(sessionId, item) {
      const opts: SessionStorageOptions = { shard: sessionId };
      const dedupeKey = `inbox:${sessionId}:dedupe:${item.id}`;
      const existing = await storage.get(dedupeKey, opts);
      if (existing !== undefined) return Number(existing);

      const nextKey = `inbox:${sessionId}:next`;
      const payload = JSON.stringify(item);
      let seq = Number((await storage.get(nextKey, opts)) ?? "0") + 1;
      while (!(await putIfAbsent(storage, `inbox:${sessionId}:${seq}`, payload, opts))) {
        seq += 1;
      }
      const claimed = await putIfAbsent(storage, dedupeKey, String(seq), opts);
      if (!claimed) {
        await storage.delete(`inbox:${sessionId}:${seq}`, opts);
        const winner = await storage.get(dedupeKey, opts);
        return winner === undefined ? seq : Number(winner);
      }
      const currentNext = Number((await storage.get(nextKey, opts)) ?? "0");
      if (seq > currentNext) {
        await storage.set(nextKey, String(seq), opts);
      }
      return seq;
    },
    async itemsAfter(sessionId, seq, limit) {
      const opts: SessionStorageOptions = { shard: sessionId };
      const nextKey = `inbox:${sessionId}:next`;
      const total = Number((await storage.get(nextKey, opts)) ?? "0");
      const items: InboxItem[] = [];
      let cursor = seq + 1;
      if (total >= cursor) {
        const end = Math.min(total, seq + limit);
        const reads: Promise<readonly [number, string | undefined]>[] = [];
        for (let i = cursor; i <= end; i += 1) {
          reads.push(
            Promise.resolve(storage.get(`inbox:${sessionId}:${i}`, opts)).then(
              (v) => [i, v] as const,
            ),
          );
        }
        const rows = await Promise.all(reads);
        for (const [index, raw] of rows) {
          cursor = index + 1;
          if (raw === undefined) continue;
          items.push({ ...(JSON.parse(raw) as Omit<InboxItem, "seq">), seq: index });
        }
      }
      let healed = total;
      while (items.length < limit) {
        const raw = await storage.get(`inbox:${sessionId}:${cursor}`, opts);
        if (raw === undefined) break;
        items.push({ ...(JSON.parse(raw) as Omit<InboxItem, "seq">), seq: cursor });
        if (cursor > healed) healed = cursor;
        cursor += 1;
      }
      if (healed > total) {
        await storage.set(nextKey, String(healed), opts);
      }
      return items;
    },
    async saveRecord(sessionId, record, throughSeq) {
      await storage.set(`s:${sessionId}:record`, JSON.stringify({ record, throughSeq }), {
        shard: sessionId,
      });
    },
    async loadRun(sessionId) {
      const opts: SessionStorageOptions = { shard: sessionId };
      const metaRaw = await storage.get(`s:${sessionId}:meta`, opts);
      if (metaRaw === undefined) return undefined;
      const start = JSON.parse(metaRaw) as SessionStartInput;
      const recRaw = await storage.get(`s:${sessionId}:record`, opts);
      if (recRaw === undefined) return { start, throughSeq: 0 };
      const { record, throughSeq } = JSON.parse(recRaw) as {
        readonly record: SessionRecord;
        readonly throughSeq: number;
      };
      return { start, record, throughSeq };
    },
    async status(sessionId) {
      const raw = await storage.get(`s:${sessionId}:status`, { shard: sessionId });
      return raw === undefined ? undefined : (raw as SessionStatus);
    },
    async setStatus(sessionId, status) {
      await storage.set(`s:${sessionId}:status`, status, { shard: sessionId });
    },
    streams: {
      async tail(sessionId) {
        const raw = await storage.get(`s:${sessionId}:stream-tail`, { shard: sessionId });
        return raw === undefined ? -1 : Number(raw);
      },
      async append(sessionId, from, lines) {
        const opts: SessionStorageOptions = { shard: sessionId };
        for (let i = 0; i < lines.length; i += 1) {
          const ok = await putIfAbsent(storage, `stream:${sessionId}:${from + i}`, lines[i]!, opts);
          if (!ok) {
            throw new Error(
              `Stream position ${from + i} already exists for session "${sessionId}".`,
            );
          }
        }
        if (lines.length > 0) {
          await storage.set(`s:${sessionId}:stream-tail`, String(from + lines.length - 1), opts);
          notifyStream(sessionId);
        }
      },
      async close(sessionId) {
        await storage.set(`s:${sessionId}:stream-closed`, "1", { shard: sessionId });
        notifyStream(sessionId);
      },
      async *read(sessionId, from) {
        const opts: SessionStorageOptions = { shard: sessionId };
        let cursor = from;
        if (cursor < 0) {
          const tailRaw = await storage.get(`s:${sessionId}:stream-tail`, opts);
          const len = tailRaw === undefined ? 0 : Number(tailRaw) + 1;
          cursor = Math.max(0, len + cursor);
        }
        while (true) {
          const tailRaw = await storage.get(`s:${sessionId}:stream-tail`, opts);
          const tail = tailRaw === undefined ? -1 : Number(tailRaw);
          let yielded = 0;
          if (tail >= cursor) {
            const reads: Promise<readonly [number, string | undefined]>[] = [];
            for (let i = cursor; i <= tail; i += 1) {
              reads.push(
                Promise.resolve(storage.get(`stream:${sessionId}:${i}`, opts)).then(
                  (v) => [i, v] as const,
                ),
              );
            }
            const rows = await Promise.all(reads);
            for (const [position, line] of rows) {
              if (line === undefined) break;
              cursor = position + 1;
              yielded += 1;
              yield { position, line };
            }
          }
          const closed = (await storage.get(`s:${sessionId}:stream-closed`, opts)) !== undefined;
          if (closed) {
            const finalTailRaw = await storage.get(`s:${sessionId}:stream-tail`, opts);
            const finalTail = finalTailRaw === undefined ? -1 : Number(finalTailRaw);
            for (let i = cursor; i <= finalTail; i += 1) {
              const line = await storage.get(`stream:${sessionId}:${i}`, opts);
              if (line !== undefined) {
                cursor = i + 1;
                yield { position: i, line };
              }
            }
            return;
          }
          if (yielded === 0) {
            await waitStream(sessionId);
          }
        }
      },
    },
    content: {
      async put(sessionId, content) {
        const opts: SessionStorageOptions = { shard: sessionId };
        const id = createUlid();
        await storage.set(`blob:${sessionId}:${id}`, encodeBase64(content), opts);
        const listKey = `s:${sessionId}:blobs`;
        const existing = await storage.get(listKey, opts);
        const ids = existing === undefined ? [] : (JSON.parse(existing) as string[]);
        ids.push(id);
        await storage.set(listKey, JSON.stringify(ids), opts);
        return id;
      },
      async get(sessionId, id) {
        const raw = await storage.get(`blob:${sessionId}:${id}`, { shard: sessionId });
        if (raw === undefined) {
          throw new Error(`Missing session content "${id}" for session "${sessionId}".`);
        }
        return decodeBase64(raw);
      },
      async delete(sessionId) {
        const opts: SessionStorageOptions = { shard: sessionId };
        const listKey = `s:${sessionId}:blobs`;
        const existing = await storage.get(listKey, opts);
        if (existing === undefined) return;
        const ids = JSON.parse(existing) as string[];
        await Promise.all(ids.map((id) => storage.delete(`blob:${sessionId}:${id}`, opts)));
        await storage.delete(listKey, opts);
      },
    },
  };
}

export function durable<Context = undefined>(
  storageOrFactory: SessionStorage | ((context: Context, lifetime: Lifetime) => SessionStorage),
): DurableEngine<Context> {
  return {
    start(app: EngineApp, context: Context): Durable {
      const storage =
        typeof storageOrFactory === "function"
          ? storageOrFactory(context, app.lifetime)
          : storageOrFactory;
      const store = storageToSessionStore(storage);
      const hosting = hostEngine(app);
      const running = new Set<string>();
      const woken = new Set<string>();
      const timers = new Set<() => void>();
      let closed = false;

      registerCleanup(app.lifetime, () => {
        closed = true;
        for (const cancel of timers) cancel();
        timers.clear();
      });

      const engineApp: App = {
        ...app,
        get durable(): Durable {
          return sd.durable;
        },
      };

      const step: SessionStepCall = async (name, input, { key }) => {
        const sessionId = key.slice(0, key.indexOf(":"));
        const steps = sessionSteps(engineApp, {
          interrupts: sd.interrupts,
          streams: store.streams,
          content: store.content,
        });
        let result: unknown;
        for (let attempt = 1; ; attempt += 1) {
          result = await steps.run(name, input, { attempt, key, sessionId });
          if (typeof result !== "object" || result === null || !("yielded" in result)) break;
        }
        return (await steps.load(result as never, sessionId)) as never;
      };

      const runOne = async (sessionId: string): Promise<void> => {
        if (closed) return;
        if (running.has(sessionId)) {
          woken.add(sessionId);
          return;
        }
        running.add(sessionId);
        try {
          await sd.run(sessionId, {
            deploymentId: app.platform.deployment.deploymentId() ?? "platform",
            step,
          });
        } finally {
          running.delete(sessionId);
          if (!closed && woken.delete(sessionId)) {
            await runOne(sessionId);
          }
        }
      };

      const wake = async (sessionId: string, options: StoreWakeOptions = {}): Promise<void> => {
        if (closed) return;
        if (storage.wake !== undefined) {
          await storage.wake(sessionId, options);
          return;
        }
        if (options.at !== undefined) {
          let cancel: (() => void) | undefined;
          cancel = scheduleTimer(options.at, () => {
            if (cancel !== undefined) timers.delete(cancel);
            void runOne(sessionId).catch((error: unknown) => {
              console.error(`Failed to run session "${sessionId}".`, error);
            });
          });
          timers.add(cancel);
          return;
        }
        void runOne(sessionId).catch((error: unknown) => {
          console.error(`Failed to run session "${sessionId}".`, error);
        });
      };

      const sd: StoreDurable = storeDurable({ store, wake });

      hosting.route({
        async deliver(token, payload) {
          const to = hookAddress(token);
          if ((await sd.durable.sessionFor(to)) === undefined) return undefined;
          const result = await sd.durable.deliver(to, payload);
          return result.accepted ? "delivered" : undefined;
        },
        runEnded: () => undefined,
        cancelRun: () => undefined,
        signInCallbacks: () => undefined,
      });

      registerSessionWaker(app.lifetime, runOne);

      return sd.durable;
    },
  };
}

export function memory(): DurableEngine<unknown> {
  return durable(() => createMemorySessionStorage());
}
