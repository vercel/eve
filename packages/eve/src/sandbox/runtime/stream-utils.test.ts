import { describe, expect, it } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancelled: () => boolean;
} {
  let cancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

describe("streamToBuffer", () => {
  it("collects every chunk without a budget", async () => {
    const { stream } = chunkedStream([Buffer.from("ab"), Buffer.from(""), Buffer.from("c")]);
    expect((await streamToBuffer(stream)).toString()).toBe("abc");
  });

  it("returns an empty buffer for an empty stream", async () => {
    const { stream } = chunkedStream([]);
    expect((await streamToBuffer(stream, { maxBytes: 0 })).byteLength).toBe(0);
  });

  it("keeps nothing and cancels for a zero budget", async () => {
    let overflows = 0;
    const { stream, cancelled } = chunkedStream([Buffer.from("abc")]);
    const result = await streamToBuffer(stream, {
      maxBytes: 0,
      onOverflow: () => (overflows += 1),
    });
    expect(result.byteLength).toBe(0);
    expect(overflows).toBe(1);
    expect(cancelled()).toBe(true);
  });

  it("does not overflow when the stream exactly fills the budget", async () => {
    let overflows = 0;
    const { stream } = chunkedStream([Buffer.from("ab"), Buffer.from("cd")]);
    const result = await streamToBuffer(stream, {
      maxBytes: 4,
      onOverflow: () => (overflows += 1),
    });
    expect(result.toString()).toBe("abcd");
    expect(overflows).toBe(0);
  });

  it("caps raw bytes across chunk boundaries, possibly mid code point", async () => {
    const { stream, cancelled } = chunkedStream([Buffer.from("a"), Buffer.from("😀b")]);
    const result = await streamToBuffer(stream, { maxBytes: 3 });
    expect(result).toEqual(Buffer.from("a😀").subarray(0, 3));
    expect(cancelled()).toBe(true);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes including multi-byte UTF-8", async () => {
    const input = Buffer.from("héllo 😀");
    expect(await streamToBuffer(bufferToStream(input))).toEqual(input);
  });

  it("round-trips an empty buffer", async () => {
    expect((await streamToBuffer(bufferToStream(new Uint8Array()))).byteLength).toBe(0);
  });
});
