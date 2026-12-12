import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    cancel,
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
  return { cancel, stream };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("concatenates every chunk without a limit", async () => {
    const { stream } = chunkedStream([bytes("ab"), new Uint8Array(), bytes("c")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abc");
    expect(stream.locked).toBe(false);
  });

  it("keeps nothing and cancels the source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("abc"), bytes("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("does not overflow when the stream ends exactly at the budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("ab"), bytes("cd")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("overflows on the first byte past an exactly filled budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([bytes("ab"), bytes("c")]);
    const result = await streamToBuffer(stream, { maxBytes: 2, onOverflow });
    expect(result.toString("utf8")).toBe("ab");
    expect(onOverflow).toHaveBeenCalledOnce();
  });

  it("cuts by bytes, so a budget can split a multi-byte code point", async () => {
    const { stream } = chunkedStream([bytes("a€")]);
    const result = await streamToBuffer(stream, { maxBytes: 3 });
    expect([...result]).toEqual([0x61, 0xe2, 0x82]);
  });
});

describe("bufferToStream", () => {
  it.each([new Uint8Array(), bytes("héllo 😀")])("round-trips %o", async (input) => {
    expect(await streamToBuffer(bufferToStream(input))).toEqual(Buffer.from(input));
  });
});
