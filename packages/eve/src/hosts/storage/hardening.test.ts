import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import type { BlobRef, PlatformBlobStore } from "./blobs.js";
import { sha256Hex } from "./blobs.js";
import { encryptedBlobStore } from "./encryption.js";
import { createPostgresPubSub, type PostgresListenClient } from "./postgres-pubsub.js";
import { assertValidSqlTableName, createPostgresStorage } from "./postgres-storage.js";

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

describe("storage hardening", () => {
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

    clients[1]!.emit("error", new Error("connection reset by peer"));
    expect(released).toEqual([
      { err: true, id: 1 },
      { err: true, id: 2 },
    ]);

    const unsub3 = pubsub.subscribe("s1", () => hits.push(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(connectCount).toBe(3);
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
});
