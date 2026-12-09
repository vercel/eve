import { describe, expect, it } from "vitest";

import { createSqliteStorage } from "#execution/core-actors/sqlite-storage.js";
import { createMemoryStorage } from "#execution/core-actors/storage.js";

describe.each([
  ["memory", createMemoryStorage],
  ["SQLite", () => createSqliteStorage(":memory:")],
] as const)("%s session storage", (_name, createStorage) => {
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
