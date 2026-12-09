import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";

import { createPostgresStorage } from "#hosts/world/postgres-storage.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createPglitePool } from "#testing/pglite-pool.js";

const pglite = await PGlite.create();
const pool = createPglitePool(pglite);
let tables = 0;
afterAll(async () => {
  await pool.end();
  await pglite.close();
});

describe.each([
  ["memory", createMemoryStorage],
  ["SQLite", () => createSqliteStorage(":memory:")],
  ["Postgres (PGlite)", () => createPostgresStorage(pglite, { table: `kv_${(tables += 1)}` })],
  ["Postgres (pg.Pool)", () => createPostgresStorage(pool, { table: `kv_${(tables += 1)}` })],
] as const)("%s session storage", (_name, createStorage) => {
  it("compare-and-swaps on the exact version and refuses stale or duplicate writes", async () => {
    const storage = createStorage();
    try {
      expect(await storage.cas("k", null, "v1")).toEqual({ ok: true, version: "1" });
      expect(await storage.cas("k", null, "again")).toEqual({ ok: false });
      expect(await storage.cas("k", "1", "v2")).toEqual({ ok: true, version: "2" });
      expect(await storage.cas("k", "1", "stale")).toEqual({ ok: false });
      expect(await storage.cas("missing", "1", "x")).toEqual({ ok: false });
      expect(await storage.get("k")).toEqual({ value: "v2", version: "2" });
      await storage.delete("k");
      expect(await storage.get("k")).toBeUndefined();
    } finally {
      storage.close?.();
    }
  });

  it.each([
    ["literal", "Session:%_\\/", ["Session:xx/row", "session:%_\\/row"]],
    ["below the surrogate range", "S\uD7FF", ["S\uE000row"]],
    ["ending in the highest scalar", "S\u{10FFFF}", ["Trow"]],
    ["made of the highest scalar", "\u{10FFFF}\u{10FFFF}", ["\u{10FFFF}row"]],
  ] as const)("lists and deletes only keys with a %s prefix", async (_case, prefix, otherKeys) => {
    const storage = createStorage();
    try {
      for (const key of [prefix, `${prefix}row`, ...otherKeys]) {
        await storage.cas(key, null, "data");
      }
      expect((await storage.list(prefix)).toSorted()).toEqual([prefix, `${prefix}row`]);

      await storage.deletePrefix?.(prefix);
      expect((await storage.list("")).toSorted()).toEqual(otherKeys);
    } finally {
      storage.close?.();
    }
  });

  it("deletes all keys for an empty prefix", async () => {
    const storage = createStorage();
    try {
      await storage.cas("Alice", null, "data");
      await storage.cas("Bob", null, "data");
      await storage.deletePrefix?.("");
      await expect(storage.list("")).resolves.toEqual([]);
    } finally {
      storage.close?.();
    }
  });
});
