import type { HistoryChunkStore } from "#execution/session/record.js";

/** Minimal key-value storage contract backing non-replay sessions and actors. */
export interface SessionStorage {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  getMany?(keys: readonly string[]): Promise<readonly (Uint8Array | undefined)[]>;
  list?(prefix: string): Promise<readonly string[]>;
  compareAndSet?(key: string, expected: Uint8Array | undefined, next: Uint8Array): Promise<boolean>;
  subscribe?(channel: string, onMessage: () => void): () => void;
}

export interface MemorySessionStorageOptions {
  readonly cas?: boolean;
  readonly subscribe?: boolean;
  readonly getMany?: boolean;
  readonly list?: boolean;
}

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createMemorySessionStorage(
  options: MemorySessionStorageOptions = {},
): SessionStorage & {
  readonly entries: Map<string, Uint8Array>;
  readonly notify: (channel: string) => void;
} {
  const entries = new Map<string, Uint8Array>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (channel: string) => {
    const set = listeners.get(channel);
    if (set === undefined) return;
    for (const listener of [...set]) listener();
  };

  const base: SessionStorage & {
    readonly entries: Map<string, Uint8Array>;
    readonly notify: (channel: string) => void;
  } = {
    entries,
    notify,
    async get(key) {
      const existing = entries.get(key);
      return existing === undefined ? undefined : new Uint8Array(existing);
    },
    async put(key, value) {
      entries.set(key, new Uint8Array(value));
      notify(key);
    },
    async delete(key) {
      entries.delete(key);
      notify(key);
    },
  };

  if (options.cas !== false) {
    base.compareAndSet = async (key, expected, next) => {
      const current = entries.get(key);
      if (!bytesEqual(current, expected)) return false;
      entries.set(key, new Uint8Array(next));
      notify(key);
      return true;
    };
  }

  if (options.list !== false) {
    base.list = async (prefix) =>
      [...entries.keys()].filter((key) => key.startsWith(prefix)).toSorted();
  }
  if (options.getMany !== false) {
    base.getMany = async (keys) => await Promise.all(keys.map((key) => base.get(key)));
  }
  if (options.subscribe !== false) {
    base.subscribe = (channel, onMessage) => {
      let set = listeners.get(channel);
      if (set === undefined) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(onMessage);
      return () => {
        set.delete(onMessage);
        if (set.size === 0) listeners.delete(channel);
      };
    };
  }

  return base;
}

export function historyChunkStoreFromStorage(storage: SessionStorage): HistoryChunkStore {
  return {
    get: (key) => storage.get(key),
    put: (key, bytes) => storage.put(key, bytes),
    delete: (key) => storage.delete(key),
  };
}
