import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import type { SessionStorage } from "#hosts/fenced/storage.js";

function restrictSqlitePermissions(filename: string): void {
  if (process.platform === "win32" || filename === ":memory:" || filename.startsWith("file:")) {
    return;
  }
  for (const target of [filename, `${filename}-wal`, `${filename}-shm`]) {
    try {
      chmodSync(target, 0o600);
    } catch {
      continue;
    }
  }
}

export function createSqliteStorage(filename: string): SessionStorage {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS eve_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      version INTEGER NOT NULL
    );
  `);
  restrictSqlitePermissions(filename);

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

  const writeCas = (
    key: string,
    expectedVersion: string | null,
    value: string,
  ): Awaited<ReturnType<SessionStorage["cas"]>> => {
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
  };
  return {
    async cas(key, expectedVersion, value) {
      return writeCas(key, expectedVersion, value);
    },
    async casMany(ops) {
      if (ops.length === 0) return [];
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = ops.map(({ key, expectedVersion, value }) =>
          writeCas(key, expectedVersion, value),
        );
        db.exec("COMMIT");
        return results;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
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
