import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import {
  constantTimeEqual,
  hasForbiddenInternalUriScheme,
  PayloadTooLargeError,
  readLimitedBytes,
  sanitizeMediaType,
} from "#hosts/runtime/http-security.js";
import type { BlobRef, PlatformBlobStore } from "./blobs.js";
import { sha256Hex } from "./blobs.js";
import { encryptedBlobStore } from "./encryption.js";
import { createPostgresPubSub, type PostgresListenClient } from "./postgres-pubsub.js";
import { assertValidSqlTableName, createPostgresStorage } from "./postgres-storage.js";
import {
  createSupabaseStorage,
  type SupabaseClientLike,
  type SupabaseQueryBuilderLike,
} from "./supabase-storage.js";

function createMemoryBlobStore(): {
  readonly raw: Map<string, Uint8Array>;
  readonly store: PlatformBlobStore;
} {
  const raw = new Map<string, Uint8Array>();
  let seq = 0;
  return {
    raw,
    store: {
      async delete(id) {
        raw.delete(id);
      },
      async get(ref) {
        const bytes = raw.get(ref.id);
        if (bytes === undefined) throw new Error("missing");
        return bytes;
      },
      async put(bytes) {
        seq += 1;
        const id = `eve-blob-test${seq}`;
        const copy = new Uint8Array(bytes);
        raw.set(id, copy);
        const ref: BlobRef = { bytes: copy.byteLength, id, sha256: await sha256Hex(copy) };
        return ref;
      },
    },
  };
}

describe("storage and http-security hardening", () => {
  it("encrypts custom PlatformBlobStore payloads with session/context AAD", async () => {
    const { raw, store } = createMemoryBlobStore();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const encrypted = encryptedBlobStore(store, { secret: key });
    const secretText = "super-secret-attachment-body";
    const plaintext = new TextEncoder().encode(secretText);

    const ref = await encrypted.put(plaintext, { context: "attachment", sessionId: "sess-a" });
    const stored = raw.get(ref.id)!;
    expect(new TextDecoder().decode(stored.subarray(0, 4))).toBe("encb");
    expect(new TextDecoder().decode(stored)).not.toContain(secretText);

    const opened = await encrypted.get(ref, { context: "attachment", sessionId: "sess-a" });
    expect(new TextDecoder().decode(opened)).toBe(secretText);

    await expect(
      encrypted.get(ref, { context: "attachment", sessionId: "sess-b" }),
    ).rejects.toThrow();
    await expect(
      encrypted.get(ref, { context: "kv-spill", sessionId: "sess-a" }),
    ).rejects.toThrow();
  });

  it("prevents PostgREST * wildcard injection on supabase deletePrefix() and list()", async () => {
    const rows = new Map<string, { value: string; version: number }>([
      ["a*b:1", { value: "target", version: 1 }],
      ["aXb:1", { value: "keep-x", version: 1 }],
      ["a999b:1", { value: "keep-999", version: 1 }],
      ["other:1", { value: "keep-other", version: 1 }],
    ]);

    const makeWildcardLikeMock = (withRangeOps: boolean): SupabaseClientLike => ({
      from() {
        let mode: "select" | "delete" = "select";
        const filters: Array<(k: string) => boolean> = [];
        const THEN = "then" as const;
        const builder: ReturnType<SupabaseClientLike["from"]> & SupabaseQueryBuilderLike = {
          delete() {
            mode = "delete";
            return builder;
          },
          eq(col, val) {
            if (col === "key") filters.push((k) => k === String(val));
            return builder;
          },
          ...(withRangeOps && {
            gte(col, val) {
              if (col === "key") filters.push((k) => k >= String(val));
              return builder;
            },
            lt(col, val) {
              if (col === "key") filters.push((k) => k < String(val));
              return builder;
            },
          }),
          insert() {
            return builder;
          },
          like(col, pattern) {
            if (col === "key") {
              const regex = new RegExp(
                `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[*%]/g, ".*")}$`,
              );
              filters.push((k) => regex.test(k));
            }
            return builder;
          },
          order() {
            return builder;
          },
          select() {
            mode = "select";
            return builder;
          },
          [THEN](onfulfilled, onrejected) {
            const matched = [...rows.keys()].filter((k) => filters.every((fn) => fn(k)));
            if (mode === "delete") {
              for (const k of matched) rows.delete(k);
              return Promise.resolve({ data: null, error: null }).then(onfulfilled, onrejected);
            }
            return Promise.resolve({
              data: matched.map((key) => ({ key, ...rows.get(key)! })),
              error: null,
            }).then(onfulfilled, onrejected);
          },
          update() {
            return builder;
          },
        };
        return builder;
      },
    });

    const storageWithRange = createSupabaseStorage(makeWildcardLikeMock(true));
    expect(await storageWithRange.list("a*b:")).toEqual(["a*b:1"]);
    await storageWithRange.deletePrefix!("a*b:");
    expect([...rows.keys()].sort()).toEqual(["a999b:1", "aXb:1", "other:1"]);

    rows.set("a*b:2", { value: "target2", version: 1 });
    const storageLikeFallback = createSupabaseStorage(makeWildcardLikeMock(false));
    expect(await storageLikeFallback.list("a*b:")).toEqual(["a*b:2"]);
    await storageLikeFallback.deletePrefix!("a*b:");
    expect([...rows.keys()].sort()).toEqual(["a999b:1", "aXb:1", "other:1"]);
  });

  it("refreshes subscribers that could have missed a commit while LISTEN was starting", async () => {
    const listening = Promise.withResolvers<void>();
    let committed = 0;
    let observed = 0;
    const pubsub = createPostgresPubSub({
      async listen() {
        await listening.promise;
        return async () => {};
      },
      async query() {
        return { rows: [] };
      },
    });
    const stop = pubsub.subscribe("session", () => {
      observed = committed;
    });
    try {
      committed++;
      listening.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed).toBe(1);
    } finally {
      stop();
      await pubsub.close?.();
    }
  });

  it("releases client on LISTEN failure and survives connection error events without crashing", async () => {
    const released: Array<{ id: number; err: boolean | Error | undefined }> = [];
    const clients: Array<EventEmitter & PostgresListenClient> = [];
    let failListenOnce = true;
    let connectCount = 0;

    const pubsub = createPostgresPubSub({
      async connect() {
        connectCount += 1;
        const id = connectCount;
        const ee = new EventEmitter();
        const client = Object.assign(ee, {
          async query(text: string) {
            if (text.startsWith("LISTEN") && failListenOnce) {
              failListenOnce = false;
              throw new Error("listen failed");
            }
            return { rows: [] };
          },
          release(err?: boolean | Error) {
            released.push({ err, id });
          },
        }) as EventEmitter & PostgresListenClient;
        clients.push(client);
        return client;
      },
      async query() {
        return { rows: [] };
      },
    });

    const hits: number[] = [];
    const unsub1 = pubsub.subscribe("s1", () => hits.push(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(released).toEqual([{ err: true, id: 1 }]);

    const unsub2 = pubsub.subscribe("s1", () => hits.push(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(connectCount).toBe(2);
    expect(hits.splice(0)).toEqual([1, 2]);

    clients[1]!.emit("error", new Error("connection reset by peer"));
    expect(released).toEqual([
      { err: true, id: 1 },
      { err: true, id: 2 },
    ]);

    const unsub3 = pubsub.subscribe("s1", () => hits.push(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(connectCount).toBe(3);
    expect(hits.splice(0)).toEqual([1, 2, 3]);
    clients[2]!.emit("notification", { channel: "eve_session_events", payload: "s1" });
    expect(hits).toEqual([1, 2, 3]);

    unsub1();
    unsub2();
    unsub3();
    await pubsub.close?.();
  });

  it("automatically reconnects and notifies existing subscribers after a listener error", async () => {
    const clients: Array<EventEmitter & PostgresListenClient> = [];
    let connectCount = 0;

    const pubsub = createPostgresPubSub(
      {
        async connect() {
          connectCount += 1;
          const ee = new EventEmitter();
          const client = Object.assign(ee, {
            async query() {
              return { rows: [] };
            },
            release() {},
          }) as EventEmitter & PostgresListenClient;
          clients.push(client);
          return client;
        },
        async query() {
          return { rows: [] };
        },
      },
      { reconnectBaseMs: 10 },
    );

    let hits = 0;
    const unsub = pubsub.subscribe("s1", () => {
      hits += 1;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(connectCount).toBe(1);
    expect(hits).toBe(1);
    hits = 0;

    clients[0]!.emit("error", new Error("connection lost"));
    await new Promise((r) => setTimeout(r, 40));
    expect(connectCount).toBe(2);
    expect(hits).toBe(1);

    clients[1]!.emit("notification", { channel: "eve_session_events", payload: "s1" });
    expect(hits).toBe(2);

    unsub();
    await pubsub.close?.();
  });

  it("rejects unsafe SQL table identifiers", () => {
    expect(assertValidSqlTableName("eve_kv")).toBe("eve_kv");
    expect(assertValidSqlTableName("public.eve_kv")).toBe("public.eve_kv");
    expect(() => assertValidSqlTableName("eve_kv; DROP TABLE users;--")).toThrow();
    expect(() =>
      createPostgresStorage({ query: async () => ({ rows: [] }) }, { table: 'bad"table' }),
    ).toThrow();
  });

  it("enforces streaming byte caps, constant-time compare, internal URI blocking, and mediaType sanitization", async () => {
    let chunksPulled = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(40));
      },
    });
    const req = new Request("https://eve.test/upload", {
      body: oversizedStream,
      duplex: "half",
      method: "POST",
    } as RequestInit);
    await expect(readLimitedBytes(req, 100)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(chunksPulled).toBeLessThanOrEqual(4);

    expect(await constantTimeEqual("secret-token", "secret-token")).toBe(true);
    expect(await constantTimeEqual("secret-token", "secret-tokeN")).toBe(false);
    expect(await constantTimeEqual("short", "much-longer-token")).toBe(false);

    expect(hasForbiddenInternalUriScheme("eve-blob://attachment/s/eve-blob-1")).toBe(true);
    expect(hasForbiddenInternalUriScheme("  EVE-URL:https://internal")).toBe(true);
    expect(hasForbiddenInternalUriScheme("eve-sandbox://file.txt")).toBe(true);
    expect(hasForbiddenInternalUriScheme("eve-chat-sdk-file://123")).toBe(true);
    expect(hasForbiddenInternalUriScheme("https://example.com/a.png")).toBe(false);

    expect(sanitizeMediaType("image/png; charset=utf-8")).toBe("image/png");
    expect(sanitizeMediaType("text/html\r\nX-Evil: 1")).toBe("application/octet-stream");
    expect(sanitizeMediaType("not a mime")).toBe("application/octet-stream");
  });
});
