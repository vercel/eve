import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly stream: ReadableStream<Uint8Array>;
} {
  const cancel = vi.fn();
  let index = 0;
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

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const { stream } = chunkedStream([]);
    const result = await streamToBuffer(stream);
    expect(result.byteLength).toBe(0);
    expect(stream.locked).toBe(false);
  });

  it("concatenates chunks without a limit", async () => {
    const { stream } = chunkedStream([bytes("ab"), new Uint8Array(0), bytes("cd")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abcd");
  });

  it("keeps nothing and reports overflow under a zero budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("abc"), bytes("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("does not report overflow for empty chunks under a zero budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([new Uint8Array(0), new Uint8Array(0)]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("does not report overflow when the stream fills the budget exactly", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("ab"), bytes("cd")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps the leading bytes of the chunk that crosses the budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("ab"), bytes("cdef"), bytes("gh")]);
    const result = await streamToBuffer(stream, { maxBytes: 3, onOverflow });
    expect(result.toString("utf8")).toBe("abc");
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cuts on a byte budget even inside a multi-byte character", async () => {
    const { stream } = chunkedStream([bytes("a\u20ac")]);
    const result = await streamToBuffer(stream, { maxBytes: 2 });
    expect([...result]).toEqual([0x61, 0xe2]);
    expect(result.toString("utf8")).toBe("a\ufffd");
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const input = bytes("h\u00e9llo \u{1F600}\n");
    expect([...(await streamToBuffer(bufferToStream(input)))]).toEqual([...input]);
  });

  it("round-trips an empty buffer", async () => {
    expect((await streamToBuffer(bufferToStream(new Uint8Array(0)))).byteLength).toBe(0);
  });
});
