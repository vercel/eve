import { describe, expect, it, vi } from "vitest";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore } from "#hosts/storage/blobs.js";

function createBatchStorage() {
  const inner = createMemoryStorage();
  const casMany = vi.fn<NonNullable<typeof inner.casMany>>(async (ops) => {
    const results = [];
    for (const { key, expectedVersion, value } of ops) {
      results.push(await inner.cas(key, expectedVersion, value));
    }
    return results;
  });
  return { ...inner, casMany };
}

describe("createBlobSpillStorage", () => {
  it("keeps small values inline and spills oversized values into chunked blobs with orphan cleanup on CAS miss", async () => {
    const inner = createMemoryStorage();
    const blobs = createChunkedKvBlobStore(inner, { chunkBytes: 32 });
    const storage = createBlobSpillStorage(inner, blobs, { thresholdBytes: 40 });

    const small = await storage.cas("session:s1", null, "small-value");
    expect(small).toEqual({ ok: true, version: "1" });
    expect((await inner.get("session:s1"))?.value).toBe("small-value");

    const large = "L".repeat(120);
    const miss = await storage.cas("session:s1", "999", large);
    expect(miss).toEqual({ ok: false });
    expect(await inner.list("blob:")).toEqual([]);

    const saved = await storage.cas("session:s1", "1", large);
    expect(saved).toEqual({ ok: true, version: "2" });
    expect((await inner.get("session:s1"))?.value.startsWith("blobref1:")).toBe(true);
    expect((await inner.list("blob:")).length).toBeGreaterThan(1);
    expect(await storage.get("session:s1")).toEqual({ value: large, version: "2" });

    await storage.delete("session:s1");
    expect(await storage.get("session:s1")).toBeUndefined();
    expect(await inner.list("blob:")).toEqual([]);
  });

  it("overlaps distinct-key blob uploads and batches inline and spilled writes together", async () => {
    const inner = createBatchStorage();
    const blobs = createChunkedKvBlobStore(inner);
    const release = Promise.withResolvers<void>();
    let inFlight = 0;
    let peak = 0;
    const put = vi.fn<typeof blobs.put>(async (bytes, meta) => {
      peak = Math.max(peak, ++inFlight);
      await release.promise;
      try {
        return await blobs.put(bytes, meta);
      } finally {
        inFlight--;
      }
    });
    const storage = createBlobSpillStorage(inner, { ...blobs, put }, { thresholdBytes: 40 });
    const first = "A".repeat(120);
    const second = "B".repeat(120);
    const pending = storage.casMany!([
      { key: "session:first", expectedVersion: null, value: first },
      { key: "session:inline", expectedVersion: null, value: "inline" },
      { key: "session:second", expectedVersion: null, value: second },
    ]);
    await Promise.resolve();
    release.resolve();

    await expect(pending).resolves.toEqual(
      Array.from({ length: 3 }, () => ({ ok: true, version: "1" })),
    );
    expect(peak).toBe(2);
    expect(inner.casMany).toHaveBeenCalledExactlyOnceWith([
      { key: "session:first", expectedVersion: null, value: expect.stringMatching(/^blobref1:/) },
      { key: "session:inline", expectedVersion: null, value: "inline" },
      { key: "session:second", expectedVersion: null, value: expect.stringMatching(/^blobref1:/) },
    ]);
    await expect(storage.get("session:first")).resolves.toEqual({ value: first, version: "1" });
    await expect(storage.get("session:second")).resolves.toEqual({ value: second, version: "1" });
  });

  it("keeps duplicate keys in input order and deletes only missed or superseded blobs", async () => {
    const inner = createBatchStorage();
    const blobs = createChunkedKvBlobStore(inner);
    const storage = createBlobSpillStorage(inner, blobs, { thresholdBytes: 40 });
    const key = "session:s-batch";
    const large = "L".repeat(120);
    const winner = "W".repeat(120);
    await storage.cas(key, null, large);
    const liveBlobKeys = await inner.list("blob:");

    await expect(
      storage.casMany!([
        { key, expectedVersion: "1", value: "inline" },
        { key, expectedVersion: "1", value: large },
        { key: "session:other", expectedVersion: null, value: "other" },
        { key, expectedVersion: "2", value: large },
        { key, expectedVersion: "3", value: winner },
      ]),
    ).resolves.toEqual([
      { ok: true, version: "2" },
      { ok: false },
      { ok: true, version: "1" },
      { ok: true, version: "3" },
      { ok: true, version: "4" },
    ]);
    expect(inner.casMany).toHaveBeenCalledOnce();
    await expect(storage.get(key)).resolves.toEqual({ value: winner, version: "4" });
    const keys = await inner.list("blob:");
    expect(keys).toHaveLength(liveBlobKeys.length);
    expect(keys.some((key) => liveBlobKeys.includes(key))).toBe(false);
  });

  it("cleans up an uncommitted spill without deleting a committed pointer when a batch throws", async () => {
    const inner = createBatchStorage();
    const blobs = createChunkedKvBlobStore(inner);
    const storage = createBlobSpillStorage(inner, blobs, { thresholdBytes: 40 });
    const error = new Error("batch write failed");
    inner.casMany.mockImplementationOnce(async ([first]) => {
      const { key, expectedVersion, value } = first!;
      await inner.cas(key, expectedVersion, value);
      throw error;
    });
    const large = "L".repeat(120);
    await expect(
      storage.casMany!([
        { key: "session:committed", expectedVersion: null, value: large },
        { key: "session:uncommitted", expectedVersion: null, value: large },
      ]),
    ).rejects.toBe(error);
    await expect(storage.get("session:committed")).resolves.toEqual({ value: large, version: "1" });
    await expect(storage.get("session:uncommitted")).resolves.toBeUndefined();
    expect(await inner.list("blob:")).toHaveLength(2);
  });

  it("cleans up successful uploads when another upload fails before the batch is sent", async () => {
    const inner = createBatchStorage();
    const blobs = createChunkedKvBlobStore(inner);
    const error = new Error("upload failed");
    const storage = createBlobSpillStorage(
      inner,
      { ...blobs, put: vi.fn(blobs.put).mockRejectedValueOnce(error) },
      { thresholdBytes: 40 },
    );
    const large = "L".repeat(120);
    await expect(
      storage.casMany!([
        { key: "session:first", expectedVersion: null, value: large },
        { key: "session:second", expectedVersion: null, value: large },
      ]),
    ).rejects.toBe(error);
    expect(inner.casMany).not.toHaveBeenCalled();
    expect(await inner.list("blob:")).toEqual([]);
  });

  it("cleans up superseded blobs on overwrite, cleans up on deletePrefix, and preserves blobs if delete fails", async () => {
    const inner = createMemoryStorage();
    const blobs = createChunkedKvBlobStore(inner, { chunkBytes: 32 });
    const storage = createBlobSpillStorage(inner, blobs, { thresholdBytes: 40 });

    const first = await storage.cas("session:s2", null, "A".repeat(120));
    expect(first).toEqual({ ok: true, version: "1" });
    const blobCountAfterFirst = (await inner.list("blob:")).length;
    expect(blobCountAfterFirst).toBeGreaterThan(1);

    const second = await storage.cas("session:s2", "1", "B".repeat(120));
    expect(second).toEqual({ ok: true, version: "2" });
    expect((await inner.list("blob:")).length).toBe(blobCountAfterFirst);
    expect(await storage.get("session:s2")).toEqual({ value: "B".repeat(120), version: "2" });

    const shrunk = await storage.cas("session:s2", "2", "tiny");
    expect(shrunk).toEqual({ ok: true, version: "3" });
    expect(await inner.list("blob:")).toEqual([]);

    await storage.cas("session:s2", "3", "C".repeat(120));
    expect((await inner.list("blob:")).length).toBeGreaterThan(1);
    await storage.deletePrefix?.("session:s2");
    expect(await inner.list("blob:")).toEqual([]);

    const failingInner = {
      ...inner,
      async delete() {
        throw new Error("row delete failed");
      },
    };
    const guarded = createBlobSpillStorage(failingInner, blobs, { thresholdBytes: 40 });
    await guarded.cas("session:s3", null, "D".repeat(120));
    await expect(guarded.delete("session:s3")).rejects.toThrow("row delete failed");
    expect(await guarded.get("session:s3")).toEqual({ value: "D".repeat(120), version: "1" });
  });

  it("round-trips, overwrites, and deletes small values that start with blobref1:", async () => {
    const inner = createMemoryStorage();
    const blobs = createChunkedKvBlobStore(inner, { chunkBytes: 32 });
    const storage = createBlobSpillStorage(inner, blobs, { thresholdBytes: 1024 });

    const created = await storage.cas("session:s-prefix", null, "blobref1:hello");
    expect(created).toEqual({ ok: true, version: "1" });
    expect(await storage.get("session:s-prefix")).toEqual({
      value: "blobref1:hello",
      version: "1",
    });

    const overwritten = await storage.cas("session:s-prefix", "1", "blobref1:not-json");
    expect(overwritten).toEqual({ ok: true, version: "2" });
    expect(await storage.get("session:s-prefix")).toEqual({
      value: "blobref1:not-json",
      version: "2",
    });

    const cleared = await storage.cas("session:s-prefix", "2", "plain-inline");
    expect(cleared).toEqual({ ok: true, version: "3" });
    expect(await storage.get("session:s-prefix")).toEqual({
      value: "plain-inline",
      version: "3",
    });

    const again = await storage.cas("session:s-prefix", "3", "blobref1:bye");
    expect(again).toEqual({ ok: true, version: "4" });
    await storage.delete("session:s-prefix");
    expect(await storage.get("session:s-prefix")).toBeUndefined();
  });
});
