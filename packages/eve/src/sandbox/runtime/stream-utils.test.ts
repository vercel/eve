import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]) {
  let index = 0;
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    cancel,
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
  });
  return { cancel, stream };
}

const bytes = (value: string) => new TextEncoder().encode(value);

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const { stream } = chunkedStream([]);
    const result = await streamToBuffer(stream);
    expect(result.byteLength).toBe(0);
  });

  it("concatenates chunks without a limit", async () => {
    const { stream } = chunkedStream([bytes("ab"), new Uint8Array(0), bytes("cd")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abcd");
  });

  it("does not overflow when output ends exactly at the limit", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("ab"), bytes("cd")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps the prefix that fits, reports overflow once, and cancels the source", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("abc"), bytes("def"), bytes("ghi")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps nothing with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("a")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not report overflow for an empty stream with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([new Uint8Array(0)]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("cuts on a byte boundary even inside a multi-byte character", async () => {
    const { stream } = chunkedStream([bytes("a😀")]);
    const result = await streamToBuffer(stream, { maxBytes: 3 });
    expect([...result]).toEqual([0x61, 0xf0, 0x9f]);
  });

  it("preserves multi-byte characters split across chunks", async () => {
    const emoji = bytes("😀");
    const { stream } = chunkedStream([
      emoji.subarray(0, 1),
      emoji.subarray(1, 3),
      emoji.subarray(3),
    ]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("😀");
  });

  it("releases the reader lock after reading", async () => {
    const { stream } = chunkedStream([bytes("x")]);
    await streamToBuffer(stream, { maxBytes: 10 });
    expect(stream.locked).toBe(false);
  });

  it("releases the reader lock when the source errors", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("boom"));
      },
    });
    await expect(streamToBuffer(stream)).rejects.toThrow("boom");
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it.each([
    ["empty", new Uint8Array(0)],
    ["multi-byte", bytes("héllo €😀")],
  ])("round-trips %s buffers through streamToBuffer", async (_name, input) => {
    const result = await streamToBuffer(bufferToStream(input));
    expect(Buffer.compare(result, Buffer.from(input))).toBe(0);
  });
});
