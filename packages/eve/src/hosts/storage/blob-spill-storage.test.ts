import { describe, expect, it, vi } from "vitest";

import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore } from "#hosts/storage/blobs.js";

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

  it("forwards inline insert batches and preserves blob cleanup and order in mixed batches", async () => {
    const inner = createMemoryStorage();
    const casMany = vi.fn<NonNullable<typeof inner.casMany>>(async (ops) =>
      Promise.all(
        ops.map(({ key, expectedVersion, value }) => inner.cas(key, expectedVersion, value)),
      ),
    );
    const blobs = createChunkedKvBlobStore(inner, { chunkBytes: 32 });
    const storage = createBlobSpillStorage({ ...inner, casMany }, blobs, { thresholdBytes: 40 });
    const key = "session:s-batch";
    await expect(
      storage.casMany!([{ key, expectedVersion: null, value: "inline" }]),
    ).resolves.toEqual([{ ok: true, version: "1" }]);
    expect(casMany).toHaveBeenCalledOnce();

    const large = "L".repeat(120);
    await expect(
      storage.casMany!([
        { key, expectedVersion: "1", value: large },
        { key, expectedVersion: "1", value: large },
        { key, expectedVersion: "2", value: "small again" },
      ]),
    ).resolves.toEqual([{ ok: true, version: "2" }, { ok: false }, { ok: true, version: "3" }]);
    await expect(storage.get(key)).resolves.toEqual({ value: "small again", version: "3" });
    await expect(inner.list("blob:")).resolves.toEqual([]);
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
