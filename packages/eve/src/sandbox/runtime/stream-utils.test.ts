import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

const chunkedStream = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

describe("streamToBuffer", () => {
  it("collects every chunk when no limit is set", async () => {
    const buffer = await streamToBuffer(chunkedStream(Buffer.from("ab"), Buffer.from("cd")));
    expect(buffer.toString("utf8")).toBe("abcd");
  });

  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(chunkedStream(), { maxBytes: 0, onOverflow });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("does not overflow when the stream ends exactly at the limit", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(chunkedStream(Buffer.from("ab"), Buffer.from("cd")), {
      maxBytes: 4,
      onOverflow,
    });
    expect(buffer.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps nothing and reports overflow for a zero-byte limit", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(chunkedStream(Buffer.from("a")), {
      maxBytes: 0,
      onOverflow,
    });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledOnce();
  });

  it("splits the overflowing chunk and stops reading", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(
      chunkedStream(Buffer.from("ab"), Buffer.from("cdef"), Buffer.from("gh")),
      { maxBytes: 3, onOverflow },
    );
    expect(buffer.toString("utf8")).toBe("abc");
    expect(onOverflow).toHaveBeenCalledOnce();
  });

  it("cancels the source stream after overflow", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Buffer.from("xxxx"));
      },
      cancel,
    });
    const buffer = await streamToBuffer(stream, { maxBytes: 6 });
    expect(buffer.byteLength).toBe(6);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("limits raw bytes, so a multi-byte code point can be split at the limit", async () => {
    const buffer = await streamToBuffer(chunkedStream(Buffer.from("a😀", "utf8")), {
      maxBytes: 3,
    });
    expect([...buffer]).toEqual([0x61, 0xf0, 0x9f]);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const bytes = Buffer.from("é€😀\u0000", "utf8");
    expect(await streamToBuffer(bufferToStream(bytes))).toEqual(bytes);
  });

  it("round-trips an empty buffer", async () => {
    expect((await streamToBuffer(bufferToStream(new Uint8Array()))).byteLength).toBe(0);
  });
});
