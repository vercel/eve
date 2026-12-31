import { describe, expect, it, vi } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { encryptedStorage } from "./encryption.js";
import { verifySessionStorage } from "./verify-session-storage.js";

describe("verifySessionStorage conformance helper", () => {
  it("passes on memory()", async () => {
    await verifySessionStorage(() => createMemoryStorage());
  });

  it("passes on sqlite(:memory:)", async () => {
    await verifySessionStorage(() => createSqliteStorage(":memory:"));
  });

  it.each(["aborted", "reordered", "rolled back"] as const)(
    "rejects a batch with %s results or writes",
    async (failure) => {
      const storage = createMemoryStorage();
      storage.casMany = async (ops) => {
        const results: Awaited<ReturnType<SessionStorage["cas"]>>[] = [];
        for (const { key, expectedVersion, value } of ops) {
          const result = await storage.cas(key, expectedVersion, value);
          results.push(result);
          if (!result.ok && failure === "aborted") {
            return ops.map((_, index) => results[index] ?? { ok: false });
          }
        }
        if (failure === "rolled back" && results.some((result) => !result.ok)) {
          await storage.delete(ops[0]!.key);
        }
        return failure === "reordered" ? results.reverse() : results;
      };
      await expect(verifySessionStorage(() => storage)).rejects.toThrow(/casMany\(\) must/);
      await expect(storage.list("")).resolves.toEqual([]);
    },
  );

  it("preserves batching and encrypts every value before passing it to storage", async () => {
    const inner = createSqliteStorage(":memory:");
    const batch = vi.spyOn(inner, "casMany");
    const storage = encryptedStorage(inner, { secret: new Uint8Array(32).fill(9) });
    await verifySessionStorage(() => storage);
    expect(batch).toHaveBeenCalledWith([
      expect.objectContaining({ value: expect.stringMatching(/^enc1:/) }),
      expect.objectContaining({ value: expect.stringMatching(/^enc1:/) }),
      expect.objectContaining({ value: expect.stringMatching(/^enc1:/) }),
      expect.objectContaining({ value: expect.stringMatching(/^enc1:/) }),
    ]);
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
