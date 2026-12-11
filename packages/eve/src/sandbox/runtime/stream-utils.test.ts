import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancelled: () => boolean;
} {
  let wasCancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.close();
      } else {
        controller.enqueue(chunk);
      }
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return { stream, cancelled: () => wasCancelled };
}

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const result = await streamToBuffer(chunkedStream([]).stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("reassembles multi-byte characters split across chunks", async () => {
    const bytes = Buffer.from("a€😀b", "utf8");
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
    const result = await streamToBuffer(chunkedStream(chunks).stream);
    expect(result.toString("utf8")).toBe("a€😀b");
  });

  it("does not overflow when input exactly fills the budget", async () => {
    const onOverflow = vi.fn();
    const source = chunkedStream([Buffer.from("ab"), Buffer.from("cd")]);
    const result = await streamToBuffer(source.stream, { maxBytes: 4, onOverflow });
    expect(result.toString("utf8")).toBe("abcd");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(source.cancelled()).toBe(false);
  });

  it("keeps nothing and cancels the source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const source = chunkedStream([Buffer.from("abc"), Buffer.from("def")]);
    const result = await streamToBuffer(source.stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(source.cancelled()).toBe(true);
  });

  it("caps at the exact byte budget even inside a multi-byte character", async () => {
    const onOverflow = vi.fn();
    const source = chunkedStream([Buffer.from("a€b", "utf8")]);
    const result = await streamToBuffer(source.stream, { maxBytes: 2, onOverflow });
    expect(Array.from(result)).toEqual([0x61, 0xe2]);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(source.cancelled()).toBe(true);
  });

  it("reads past chunk boundaries until the budget is reached", async () => {
    const source = chunkedStream([Buffer.from("abc"), Buffer.from("def"), Buffer.from("ghi")]);
    const result = await streamToBuffer(source.stream, { maxBytes: 5 });
    expect(result.toString("utf8")).toBe("abcde");
  });
});

describe("bufferToStream", () => {
  it("round-trips empty and multi-byte buffers", async () => {
    for (const text of ["", "日本語 😀"]) {
      const buffer = Buffer.from(text, "utf8");
      const result = await streamToBuffer(bufferToStream(buffer));
      expect(result.equals(buffer)).toBe(true);
    }
  });
});
