import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]) {
  const cancel = vi.fn();
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    cancel,
    pull(controller) {
      const chunk = chunks[pulls++];
      if (chunk === undefined) {
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
  });
  return { cancel, pulls: () => pulls, stream };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("streamToBuffer", () => {
  it("concatenates every chunk without a limit", async () => {
    const { stream } = chunkedStream([bytes("ab"), bytes("€"), bytes("cd")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("ab€cd");
  });

  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps nothing and cancels under a zero byte budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("abc"), bytes("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not overflow when the stream ends exactly at the budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([bytes("ab"), bytes("cd")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cuts mid-chunk at the byte budget and stops reading", async () => {
    const onOverflow = vi.fn();
    const source = chunkedStream([bytes("ab"), bytes("cdef"), bytes("gh")]);
    const result = await streamToBuffer(source.stream, { maxBytes: 3, onOverflow });
    expect(result.toString("utf8")).toBe("abc");
    expect(result.byteLength).toBe(3);
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(source.cancel).toHaveBeenCalledOnce();
    expect(source.pulls()).toBeLessThan(4);
  });

  it("caps raw bytes even inside a multi-byte UTF-8 sequence", async () => {
    const { stream } = chunkedStream([bytes("a€")]);
    const result = await streamToBuffer(stream, { maxBytes: 3 });
    expect([...result]).toEqual([0x61, 0xe2, 0x82]);
  });

  it("releases the reader lock after overflow", async () => {
    const { stream } = chunkedStream([bytes("abcdef")]);
    await streamToBuffer(stream, { maxBytes: 2 });
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const input = bytes("héllo 😀");
    expect([...(await streamToBuffer(bufferToStream(input)))]).toEqual([...input]);
  });

  it("round-trips an empty buffer", async () => {
    expect((await streamToBuffer(bufferToStream(new Uint8Array()))).byteLength).toBe(0);
  });
});
