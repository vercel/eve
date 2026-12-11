import { describe, expect, it } from "vitest";

import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { upstash } from "#hosts/runtime/node-strategies.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createUpstashStorage, UPSTASH_CAS_LUA, type UpstashRedisLike } from "./upstash-storage.js";

function globToRegex(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      i += 1;
      regex += pattern[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "*") {
      regex += ".*";
    } else if (ch === "?") {
      regex += ".";
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex, "s");
}

function autoDeserialize(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function createFakeUpstashRedis(options?: {
  readonly scanBatchSize?: number;
  readonly withPubSub?: boolean;
}): {
  readonly redis: UpstashRedisLike;
  readonly store: Map<string, { value: string; ttl?: number }>;
  readonly scriptsSeen: string[];
} {
  const store = new Map<string, { value: string; ttl?: number }>();
  const scriptsSeen: string[] = [];
  const channels = new Map<string, Set<(msg: string) => void>>();
  const scanBatchSize = options?.scanBatchSize ?? 3;

  const redis: UpstashRedisLike = {
    async del(...keys: string[]) {
      let deleted = 0;
      for (const key of keys) {
        if (store.delete(key)) deleted += 1;
      }
      return deleted;
    },

    async eval<TArgs extends unknown[], TData = unknown>(
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TData> {
      scriptsSeen.push(script);
      expect(script).toBe(UPSTASH_CAS_LUA);
      const key = keys[0]!;
      const expected = String(args[0] ?? "");
      const value = String(args[1] ?? "");
      const ttl = Number(args[2] ?? 0);
      const current = store.get(key)?.value;

      if (expected === "") {
        if (current !== undefined) return null as TData;
        store.set(key, { ...(ttl > 0 && { ttl }), value: `1:${value}` });
        return autoDeserialize("1") as TData;
      }
      if (current === undefined) return null as TData;
      const sep = current.indexOf(":");
      if (sep <= 0) return null as TData;
      const ver = current.slice(0, sep);
      if (ver !== expected) return null as TData;
      const nextVer = String(Number(ver) + 1);
      store.set(key, { ...(ttl > 0 && { ttl }), value: `${nextVer}:${value}` });
      return autoDeserialize(nextVer) as TData;
    },

    async get<T = string>(key: string): Promise<T | null> {
      const entry = store.get(key);
      if (entry === undefined) return null;
      return autoDeserialize(entry.value) as T;
    },

    async scan(
      cursor: number | string,
      opts?: { readonly match?: string; readonly count?: number },
    ) {
      const allKeys = [...store.keys()];
      const regex = opts?.match !== undefined ? globToRegex(opts.match) : undefined;
      const start = Number(cursor);
      const end = Math.min(allKeys.length, start + scanBatchSize);
      const slice = allKeys.slice(start, end);
      if (start > 0 && slice.length > 0) slice.push(allKeys[start - 1]!);
      const matched = regex === undefined ? slice : slice.filter((k) => regex.test(k));
      const nextCursor = end >= allKeys.length ? "0" : String(end);
      return [nextCursor, matched] as const;
    },

    async set(key: string, value: unknown) {
      store.set(key, { value: typeof value === "string" ? value : JSON.stringify(value) });
      return "OK";
    },

    ...(options?.withPubSub === true && {
      async publish(channel: string, message: string) {
        const subs = channels.get(channel);
        if (subs === undefined) return 0;
        for (const fn of subs) fn(message);
        return subs.size;
      },
      async subscribe(channel: string, callback: (message: string) => void) {
        let subs = channels.get(channel);
        if (subs === undefined) {
          subs = new Set();
          channels.set(channel, subs);
        }
        subs.add(callback);
        return {
          async unsubscribe() {
            subs.delete(callback);
          },
        };
      },
    }),
  };

  return { redis, scriptsSeen, store };
}

describe("upstash() Redis storage driver and session strategy", () => {
  it("runs atomic Lua CAS with zero TOCTOU race, TTL support, and immunity to auto-deserialization", async () => {
    const { redis, store } = createFakeUpstashRedis();
    const storage = createUpstashStorage(redis, { keyPrefix: "test:", ttlSeconds: 3600 });

    const inserts = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        storage.cas("race:k", null, JSON.stringify({ colon: "a:b:c", winner: i })),
      ),
    );
    const insertWinners = inserts.filter((r) => r.ok);
    expect(insertWinners).toHaveLength(1);
    expect(insertWinners[0]).toEqual({ ok: true, version: "1" });
    expect(store.get("test:race:k")?.ttl).toBe(3600);

    const read1 = await storage.get("race:k");
    expect(read1?.version).toBe("1");
    expect(JSON.parse(read1!.value)).toMatchObject({ colon: "a:b:c" });

    const updates = await Promise.all(
      Array.from({ length: 20 }, (_, i) => storage.cas("race:k", "1", `12345:${i}`)),
    );
    const updateWinners = updates.filter((r) => r.ok);
    expect(updateWinners).toHaveLength(1);
    expect(updateWinners[0]).toEqual({ ok: true, version: "2" });

    expect(await storage.cas("race:k", "1", "stale")).toEqual({ ok: false });
    expect(await storage.cas("race:k", "invalid", "bad")).toEqual({ ok: false });

    const read2 = await storage.get("race:k");
    expect(read2?.version).toBe("2");
    expect(read2?.value.startsWith("12345:")).toBe(true);
  });

  it("throws when SCAN exhausts MAX_SCAN_ITERATIONS before cursor returns to 0 in list() and deletePrefix()", async () => {
    let scanCalls = 0;
    let delCalls = 0;
    const endlessRedis: UpstashRedisLike = {
      async del() {
        delCalls += 1;
        return 0;
      },
      async eval<_TArgs extends unknown[] = unknown[], TData = unknown>() {
        return null as TData;
      },
      async get() {
        return null;
      },
      async scan() {
        scanCalls += 1;
        return [String(scanCalls), [`eve:stuck:${scanCalls}`]] as const;
      },
    };
    const storage = createUpstashStorage(endlessRedis, { keyPrefix: "eve:" });

    await expect(storage.list("stuck:")).rejects.toThrow(
      /Upstash scan for prefix "stuck:" exceeded 10000 iterations before completing/,
    );
    expect(scanCalls).toBe(10_000);

    scanCalls = 0;
    await expect(storage.deletePrefix?.("stuck:")).rejects.toThrow(
      /Upstash scan for prefix "stuck:" exceeded 10000 iterations before completing/,
    );
    expect(scanCalls).toBe(10_000);
    expect(delCalls).toBe(0);
  });

  it("paginates SCAN across cursors, deduplicates, escapes glob metacharacters, and deletes prefixes", async () => {
    const { redis } = createFakeUpstashRedis({ scanBatchSize: 2 });
    const storage = createUpstashStorage(redis, { keyPrefix: "eve:" });

    await storage.cas("p*1:a", null, "1");
    await storage.cas("pX1:a", null, "2");
    await storage.cas("line:s1:0003", null, "c");
    await storage.cas("line:s1:0001", null, "a");
    await storage.cas("line:s1:0002", null, "b");
    await storage.cas("line:s2:0001", null, "d");

    expect(await storage.list("p*1:")).toEqual(["p*1:a"]);
    expect(await storage.list("line:s1:")).toEqual([
      "line:s1:0001",
      "line:s1:0002",
      "line:s1:0003",
    ]);

    await storage.deletePrefix?.("line:s1:");
    expect(await storage.list("line:s1:")).toEqual([]);
    expect(await storage.list("line:s2:")).toEqual(["line:s2:0001"]);

    await storage.delete("line:s2:0001");
    expect(await storage.get("line:s2:0001")).toBeUndefined();
  });

  it("wakes cross-replica stream subscribers via Redis pub/sub and persists encrypted sessions", async () => {
    const { redis, store } = createFakeUpstashRedis({ withPubSub: true });
    const key = new Uint8Array(32).fill(7);

    const makeAgent = (reply: string) =>
      defineAgent({
        instructions: "Reply via Upstash.",
        model: createScriptedModel([reply]).model,
        modelContextWindowTokens: 128_000,
      });

    const replicaA = createRuntime({
      agent: makeAgent("unused"),
      sessions: upstash(redis, { encryption: { key }, keyPrefix: "app:" }),
    });
    const replicaB = createRuntime({
      agent: makeAgent("Live over Upstash!"),
      sessions: upstash(redis, { encryption: { key }, keyPrefix: "app:" }),
    });

    const controller = new AbortController();
    const seen: string[] = [];
    const streaming = (async () => {
      for await (const event of replicaA.session("up-live-1").stream({
        follow: true,
        signal: controller.signal,
      })) {
        seen.push(event.type);
        if (event.type === "turn.settled") controller.abort();
      }
    })();

    await new Promise((resolve) => setTimeout(resolve, 40));
    const res = await replicaB.run("Secret Upstash Payload", { id: "up-live-1" });
    expect(res.status).toBe("completed");
    expect(res.text).toBe("Live over Upstash!");

    await streaming;
    expect(seen).toContain("delivery.admitted");
    expect(seen).toContain("turn.settled");

    for (const [k, entry] of store.entries()) {
      expect(k.startsWith("app:")).toBe(true);
      expect(entry.value).not.toContain("Secret Upstash Payload");
      expect(entry.value.includes("enc1:")).toBe(true);
    }

    await replicaA.close();
    await replicaB.close();
  });
});
