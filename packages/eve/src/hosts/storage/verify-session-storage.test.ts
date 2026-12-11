import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { normalizePostgresClient } from "./postgres-drivers.js";
import { createPostgresStorage } from "./postgres-storage.js";
import { createUpstashStorage, UPSTASH_CAS_LUA, type UpstashRedisLike } from "./upstash-storage.js";
import { verifySessionStorage } from "./verify-session-storage.js";

const pglite = await PGlite.create();

afterAll(async () => {
  await pglite.close();
});

function createFakeUpstashClient(): UpstashRedisLike {
  const store = new Map<string, string>();
  const globToRegex = (pattern: string) => {
    let re = "^";
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i]!;
      if (ch === "\\" && i + 1 < pattern.length) {
        i += 1;
        re += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (ch === "*") {
        re += ".*";
      } else if (ch === "?") {
        re += ".";
      } else {
        re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`${re}$`, "s");
  };

  return {
    async del(...keys: string[]) {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count += 1;
      }
      return count;
    },
    async eval<TArgs extends unknown[] = unknown[], TData = unknown>(
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TData> {
      if (script !== UPSTASH_CAS_LUA) throw new Error("unexpected lua script");
      const [key] = keys;
      const expected = String(args[0] ?? "");
      const value = String(args[1] ?? "");
      const raw = store.get(key!);
      if (expected === "") {
        if (raw !== undefined) return null as TData;
        store.set(key!, `1:${value}`);
        return "1" as TData;
      }
      if (raw === undefined) return null as TData;
      const sep = raw.indexOf(":");
      const curVer = sep < 0 ? "" : raw.slice(0, sep);
      if (curVer !== expected) return null as TData;
      const next = String(Number(curVer) + 1);
      store.set(key!, `${next}:${value}`);
      return next as TData;
    },
    async get<T = unknown>(key: string) {
      return (store.get(key) ?? null) as T | null;
    },
    async scan(cursor, options) {
      const idx = Number(cursor);
      const regex = globToRegex(options?.match ?? "*");
      const matched = [...store.keys()].filter((k) => regex.test(k)).sort();
      const count = options?.count ?? 100;
      const page = matched.slice(idx, idx + count);
      const nextCursor = idx + page.length < matched.length ? String(idx + page.length) : "0";
      return [nextCursor, page] as const;
    },
  };
}

describe("verifySessionStorage conformance helper", () => {
  it("passes on memory()", async () => {
    await verifySessionStorage(() => createMemoryStorage());
  });

  it("passes on sqlite(:memory:)", async () => {
    await verifySessionStorage(() => createSqliteStorage(":memory:"));
  });

  it("passes on postgres() backed by PGlite", async () => {
    const queryable = normalizePostgresClient(pglite);
    await verifySessionStorage(() =>
      createPostgresStorage(queryable, { table: "eve_verify_storage_kv" }),
    );
  });

  it("passes on upstash() mock client", async () => {
    await verifySessionStorage(() => createUpstashStorage(createFakeUpstashClient()));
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
