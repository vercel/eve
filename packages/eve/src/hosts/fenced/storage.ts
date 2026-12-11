export interface StoredEntry {
  readonly value: string;
  readonly version: string;
}

export interface SessionStorage {
  get(key: string): Promise<StoredEntry | undefined>;
  cas(
    key: string,
    expectedVersion: string | null,
    value: string,
  ): Promise<{ readonly ok: true; readonly version: string } | { readonly ok: false }>;
  putImmutable?(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  deletePrefix?(prefix: string): Promise<void>;
  list(prefix: string): Promise<readonly string[]>;
  close?(): Promise<void> | void;
}

export function createMemoryStorage(): SessionStorage {
  const entries = new Map<string, { value: string; version: number }>();
  return {
    async cas(key, expectedVersion, value) {
      const current = entries.get(key);
      if (expectedVersion === null) {
        if (current !== undefined) return { ok: false };
        entries.set(key, { value, version: 1 });
        return { ok: true, version: "1" };
      }
      if (current === undefined || String(current.version) !== expectedVersion) {
        return { ok: false };
      }
      const nextVersion = current.version + 1;
      entries.set(key, { value, version: nextVersion });
      return { ok: true, version: String(nextVersion) };
    },
    async delete(key) {
      entries.delete(key);
    },
    async deletePrefix(prefix) {
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    },
    async get(key) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      return { value: entry.value, version: String(entry.version) };
    },
    async list(prefix) {
      const keys: string[] = [];
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) keys.push(key);
      }
      return keys;
    },
  };
}
