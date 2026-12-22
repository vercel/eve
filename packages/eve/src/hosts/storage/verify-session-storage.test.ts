import { describe, expect, it } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { verifySessionStorage } from "./verify-session-storage.js";

describe("verifySessionStorage conformance helper", () => {
  it("passes on memory()", async () => {
    await verifySessionStorage(() => createMemoryStorage());
  });

  it("passes on sqlite(:memory:)", async () => {
    await verifySessionStorage(() => createSqliteStorage(":memory:"));
  });

  it("fails loudly when a custom adapter returns the same version string on update", async () => {
    const broken = (): SessionStorage => {
      const map = new Map<string, string>();
      return {
        async cas(key, expectedVersion, value) {
          if (expectedVersion === null && map.has(key)) return { ok: false };
          if (expectedVersion !== null && (!map.has(key) || expectedVersion !== "constant-v1")) {
            return { ok: false };
          }
          map.set(key, value);
          return { ok: true, version: "constant-v1" };
        },
        async delete(key) {
          map.delete(key);
        },
        async get(key) {
          const v = map.get(key);
          return v === undefined ? undefined : { value: v, version: "constant-v1" };
        },
        async list(prefix) {
          return [...map.keys()].filter((k) => k.startsWith(prefix));
        },
      };
    };

    await expect(verifySessionStorage(broken)).rejects.toThrow(/strictly new version string/);
  });
});
