import { createRequire } from "node:module";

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
  delete(key: string): Promise<void>;
  deletePrefix?(prefix: string): Promise<void>;
  list(prefix: string): Promise<readonly string[]>;
  close?(): void;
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

interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): { readonly changes: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export function createSqliteStorage(filename: string): SessionStorage {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require("node:sqlite") as {
    readonly DatabaseSync: new (path: string) => SqliteDatabase;
  };
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS eve_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      version INTEGER NOT NULL
    );
  `);

  const stmtGet = db.prepare("SELECT value, version FROM eve_kv WHERE key = ?");
  const stmtInsert = db.prepare(
    "INSERT OR IGNORE INTO eve_kv (key, value, version) VALUES (?, ?, 1)",
  );
  const stmtUpdate = db.prepare(
    "UPDATE eve_kv SET value = ?, version = ? WHERE key = ? AND version = ?",
  );
  const stmtDelete = db.prepare("DELETE FROM eve_kv WHERE key = ?");
  const utf8 = db.prepare("PRAGMA encoding").get()?.encoding === "UTF-8";
  const matchingPrefix = utf8 ? "key >= ? AND key < CAST(? AS TEXT)" : "instr(key, ?) = 1";
  const prefixArgs = (prefix: string) => {
    if (!utf8) return [prefix];
    if (prefix === "") return [prefix, Buffer.from([0xff])];
    const upper = Buffer.from(prefix);
    upper[upper.length - 1] = upper[upper.length - 1]! + 1;
    return [prefix, upper];
  };
  const stmtDeletePrefix = db.prepare(`DELETE FROM eve_kv WHERE ${matchingPrefix}`);
  const stmtList = db.prepare(`SELECT key FROM eve_kv WHERE ${matchingPrefix}`);

  return {
    async cas(key, expectedVersion, value) {
      if (expectedVersion === null) {
        const result = stmtInsert.run(key, value);
        return Number(result.changes) === 1 ? { ok: true, version: "1" } : { ok: false };
      }
      const expected = Number(expectedVersion);
      if (!Number.isInteger(expected)) return { ok: false };
      const nextVersion = expected + 1;
      const result = stmtUpdate.run(value, nextVersion, key, expected);
      return Number(result.changes) === 1
        ? { ok: true, version: String(nextVersion) }
        : { ok: false };
    },
    close() {
      db.close();
    },
    async delete(key) {
      stmtDelete.run(key);
    },
    async deletePrefix(prefix) {
      stmtDeletePrefix.run(...prefixArgs(prefix));
    },
    async get(key) {
      const row = stmtGet.get(key);
      if (row === undefined) return undefined;
      return { value: String(row.value), version: String(row.version) };
    },
    async list(prefix) {
      return stmtList.all(...prefixArgs(prefix)).map((row) => String(row.key));
    },
  };
}
