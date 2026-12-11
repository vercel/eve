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
      if (chunk === undefined) {
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
  });
  return { cancel, stream };
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("concatenates chunks and skips empty ones", async () => {
    const { stream } = chunkedStream([bytes("ab"), new Uint8Array(0), bytes("c€")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abc€");
  });

  it("does not overflow when the total exactly equals maxBytes", async () => {
    const onOverflow = vi.fn();
    const { stream, cancel } = chunkedStream([bytes("abc"), bytes("de")]);
    const result = await streamToBuffer(stream, { maxBytes: 5, onOverflow });
    expect(result.toString("utf8")).toBe("abcde");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps nothing, signals overflow once, and cancels the source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { stream, cancel } = chunkedStream([bytes("abc"), bytes("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cuts at the exact byte budget across chunk boundaries", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([bytes("abc"), bytes("defgh"), bytes("ijk")]);
    const result = await streamToBuffer(stream, { maxBytes: 5, onOverflow });
    expect(result.toString("utf8")).toBe("abcde");
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it("cuts at a byte boundary even when it falls inside a multi-byte character", async () => {
    const { stream } = chunkedStream([bytes("a€")]);
    const result = await streamToBuffer(stream, { maxBytes: 3 });
    expect([...result]).toEqual([0x61, 0xe2, 0x82]);
    expect(new TextDecoder().decode(result)).toBe("a\uFFFD");
  });

  it("resolves even when the source rejects cancellation", async () => {
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error("cancel failed");
      },
      start(controller) {
        controller.enqueue(bytes("overflow"));
      },
    });
    const result = await streamToBuffer(stream, { maxBytes: 2 });
    expect(result.toString("utf8")).toBe("ov");
  });
});

describe("bufferToStream", () => {
  it.each([new Uint8Array(0), bytes("é€😀\nline")])("round-trips %j", async (buf) => {
    expect([...(await streamToBuffer(bufferToStream(buf)))]).toEqual([...buf]);
  });
});
