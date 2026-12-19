import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createPostgresStorage } from "#hosts/storage/postgres-storage.js";
import { describeSessionStorageContract } from "#testing/contracts/session-storage.js";
import { createPglitePool } from "#testing/pglite-pool.js";

describeSessionStorageContract({
  create: async () => ({ storage: createMemoryStorage() }),
  name: "memory",
});

describeSessionStorageContract({
  create: async () => ({ storage: createSqliteStorage(":memory:") }),
  name: "SQLite (:memory:)",
});

describeSessionStorageContract({
  create: async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-storage-contract-"));
    const dbPath = join(dir, "sessions.sqlite");
    return {
      cleanup: () => rmSync(dir, { force: true, recursive: true }),
      reopen: async () => createSqliteStorage(dbPath),
      storage: createSqliteStorage(dbPath),
    };
  },
  name: "SQLite (file)",
});

describeSessionStorageContract({
  create: async () => {
    const db = new PGlite();
    await db.waitReady;
    const pool = createPglitePool(db);
    return {
      cleanup: async () => {
        await pool.end();
        await db.close();
      },
      reopen: async () => createPostgresStorage(pool),
      storage: createPostgresStorage(pool),
    };
  },
  name: "Postgres (PGlite)",
});

describe("SQLite file permissions", () => {
  it.skipIf(process.platform === "win32")(
    "restricts file-backed SQLite database permissions to owner-only (0600)",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "eve-sqlite-perms-"));
      const dbPath = join(dir, "dev.db");
      const storage = createSqliteStorage(dbPath);
      try {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const suffix of ["-wal", "-shm"]) {
          let stat;
          try {
            stat = statSync(`${dbPath}${suffix}`);
          } catch {
            continue;
          }
          expect(stat.mode & 0o777).toBe(0o600);
        }
      } finally {
        storage.close?.();
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
});
