/** Versioned key-value record returned by {@link SessionStorage.get}. */
export interface StoredEntry {
  /** UTF-8 string value stored under the key. */
  readonly value: string;
  /** Opaque compare-and-swap version token that changes on every successful write. */
  readonly version: string;
}

/**
 * Minimal compare-and-swap key-value storage contract accepted by {@link storage}.
 *
 * Runtime `list(prefix)` queries use two bounded key prefixes so adapters can index or partition
 * efficiently without scanning historical sessions:
 * - `lines:<sessionId>/` — per-session append-only event stream chunks.
 * - `alarm:` — active wake and lease-expiry index entries scanned by `runtime.wakeDueSessions()`.
 */
export interface SessionStorage {
  /** Reads the current value and opaque CAS version for `key`, or `undefined` if absent. */
  get(key: string): Promise<StoredEntry | undefined>;
  /**
   * Atomically writes `value` if and only if `key` is currently absent (`expectedVersion === null`)
   * or its stored version equals `expectedVersion`, returning a strictly new `version` string on success.
   */
  cas(
    key: string,
    expectedVersion: string | null,
    value: string,
  ): Promise<{ readonly ok: true; readonly version: string } | { readonly ok: false }>;
  /**
   * Optional batched CAS. Each operation succeeds or fails independently, as with a separate
   * `cas()` call. A failed comparison must not abort or roll back any sibling operation.
   * Return one result per operation in input order (an empty array for an empty batch).
   * Operations on the same key must execute in input order and observe earlier writes to that
   * key in the batch. Operations on distinct keys may execute in any order.
   */
  casMany?(
    ops: readonly {
      readonly key: string;
      readonly expectedVersion: string | null;
      readonly value: string;
    }[],
  ): Promise<readonly ({ readonly ok: true; readonly version: string } | { readonly ok: false })[]>;
  /** Deletes a single `key` if present (no-op when absent). */
  delete(key: string): Promise<void>;
  /** Optional bulk deletion removing every key starting with `prefix`. */
  deletePrefix?(prefix: string): Promise<void>;
  /**
   * Lists all keys starting with the literal `prefix` (bounded to `lines:<sessionId>/` and `alarm:`
   * during normal runtime operation).
   */
  list(prefix: string): Promise<readonly string[]>;
  /** Optional cleanup hook invoked when `runtime.close()` shuts down the strategy. */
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
