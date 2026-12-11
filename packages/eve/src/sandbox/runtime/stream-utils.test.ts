import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function streamOf(chunks: readonly string[], onCancel = vi.fn()) {
  const pending = chunks.map((chunk) => Buffer.from(chunk, "utf8"));
  const stream = new ReadableStream<Uint8Array>({
    cancel: onCancel,
    pull(controller) {
      const next = pending.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
  });
  return { onCancel, stream };
}

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const { stream } = streamOf([]);
    const buffer = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it("concatenates every chunk without a limit", async () => {
    const { stream } = streamOf(["ab", "", "cd"]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abcd");
  });

  it("keeps nothing and cancels the source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { onCancel, stream } = streamOf(["abc", "def"]);
    const buffer = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("does not overflow when the stream ends exactly at the budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = streamOf(["abc", "def"]);
    const buffer = await streamToBuffer(stream, { maxBytes: 6, onOverflow });
    expect(buffer.toString("utf8")).toBe("abcdef");
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps exactly maxBytes raw bytes, even inside a multi-byte character", async () => {
    const onOverflow = vi.fn();
    const { stream } = streamOf(["a€", "😀b"]);
    const buffer = await streamToBuffer(stream, { maxBytes: 6, onOverflow });
    expect(buffer).toEqual(Buffer.from("a€😀", "utf8").subarray(0, 6));
    expect(onOverflow).toHaveBeenCalledOnce();
  });
});

describe("bufferToStream", () => {
  it.each([[""], ["héllo 😀"]])("round-trips %j through streamToBuffer", async (text) => {
    const bytes = Buffer.from(text, "utf8");
    expect(await streamToBuffer(bufferToStream(bytes))).toEqual(bytes);
  });
});
