import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { describeSessionStorageContract } from "#testing/contracts/session-storage.js";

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
