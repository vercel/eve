import { describe, expect, it } from "vitest";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import {
  createChunkedKvBlobStore,
  verifyBlob,
  worldStreamBlobs,
  type BlobCipher,
  type WorldStreamPort,
} from "#hosts/storage/blobs.js";
import { resolveWorldCipher } from "#hosts/storage/encryption.js";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function createMemoryWorldStreamPort(): {
  readonly port: WorldStreamPort;
  readonly streams: Map<string, { chunks: Uint8Array[]; closed: boolean }>;
} {
  const streams = new Map<string, { chunks: Uint8Array[]; closed: boolean }>();
  const key = (runId: string, name: string) => `${runId}:${name}`;
  return {
    port: {
      streams: {
        async close(runId, name) {
          const entry = streams.get(key(runId, name));
          if (entry) entry.closed = true;
        },
        async getChunks(runId, name, { cursor, limit }) {
          const chunks = streams.get(key(runId, name))?.chunks ?? [];
          const start = cursor === undefined ? 0 : Number(cursor);
          const slice = chunks.slice(start, start + limit);
          const next = start + slice.length;
          return {
            cursor: next < chunks.length ? String(next) : null,
            data: slice.map((data) => ({ data })),
            hasMore: next < chunks.length,
          };
        },
        async write(runId, name, chunk) {
          const k = key(runId, name);
          const entry = streams.get(k) ?? { chunks: [], closed: false };
          entry.chunks.push(new Uint8Array(chunk));
          streams.set(k, entry);
        },
        async writeMulti(runId, name, chunks) {
          const k = key(runId, name);
          const entry = streams.get(k) ?? { chunks: [], closed: false };
          for (const chunk of chunks) entry.chunks.push(new Uint8Array(chunk));
          streams.set(k, entry);
        },
      },
    },
    streams,
  };
}

describe("createChunkedKvBlobStore", () => {
  it("chunks large payloads across KV rows, verifies hashes on read, and deletes all chunks", async () => {
    const storage = createMemoryStorage();
    const blobs = createChunkedKvBlobStore(storage, { chunkBytes: 16 });
    const payload = encode("a".repeat(55));
    const meta = { context: "chunk", sessionId: "s-1" };

    const ref = await blobs.put(payload, meta);
    expect(ref.bytes).toBe(55);
    expect(ref.sha256).toHaveLength(64);
    expect(await storage.list(`blob:${ref.id}/`)).toHaveLength(4);

    const restored = await blobs.get(ref, meta);
    expect(decode(restored)).toBe("a".repeat(55));

    await blobs.delete!(ref.id, meta);
    expect(await storage.list(`blob:${ref.id}`)).toEqual([]);
    await expect(blobs.get(ref, meta)).rejects.toThrow(/missing/);
  });

  it("supports an optional cipher and rejects tampered chunks", async () => {
    const storage = createMemoryStorage();
    const worldCipher = await resolveWorldCipher({
      key: new Uint8Array(32).fill(7),
      runId: "run-kv",
    });
    const cipher: BlobCipher = {
      open: (bytes) => worldCipher.open(bytes, "blob"),
      seal: (bytes) => worldCipher.seal(bytes, "blob"),
    };
    const blobs = createChunkedKvBlobStore(storage, { chunkBytes: 32, cipher });
    const meta = { context: "tool", sessionId: "s-enc" };
    const ref = await blobs.put(encode("TOP-SECRET-BLOB-PAYLOAD"), meta);

    const storedKeys = await storage.list("blob:");
    for (const k of storedKeys) {
      expect((await storage.get(k))?.value).not.toContain("TOP-SECRET-BLOB-PAYLOAD");
    }
    expect(decode(await blobs.get(ref, meta))).toBe("TOP-SECRET-BLOB-PAYLOAD");

    const plainBlobs = createChunkedKvBlobStore(storage, { chunkBytes: 32 });
    const plainRef = await plainBlobs.put(encode("integrity-check"), meta);
    const chunkKey = `blob:${plainRef.id}/0`;
    const entry = (await storage.get(chunkKey))!;
    await storage.cas(chunkKey, entry.version, "AAAA");
    await expect(plainBlobs.get(plainRef, meta)).rejects.toThrow(/sha256/);
  });
});

describe("worldStreamBlobs", () => {
  it("writes chunked streams, closes them, verifies hashes, and requires runId", async () => {
    const { port, streams } = createMemoryWorldStreamPort();
    const blobs = worldStreamBlobs(port);
    const payload = new Uint8Array(130 * 1024).fill(42);
    const meta = { context: "checkpoint", runId: "wrun_1", sessionId: "s-1" };

    const ref = await blobs.put(payload, meta);
    const stream = streams.get(`wrun_1:${ref.id}`);
    expect(stream?.closed).toBe(true);
    expect(stream?.chunks.length).toBe(3);

    const read = await blobs.get(ref, meta);
    expect(read).toEqual(payload);

    await expect(
      blobs.put(encode("x"), { context: "checkpoint", sessionId: "s-1" }),
    ).rejects.toThrow(/runId/);
  });

  it("verifyBlob rejects mismatched length or digest", async () => {
    await expect(
      verifyBlob({ bytes: 3, id: "b1", sha256: "0".repeat(64) }, encode("abc"), "in test"),
    ).rejects.toThrow(/sha256/);
  });
});
