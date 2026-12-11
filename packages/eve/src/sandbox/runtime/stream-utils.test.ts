import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[], { open = false } = {}) {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (!open) controller.close();
    },
    cancel,
  });
  return { cancel, stream };
}

describe("streamToBuffer", () => {
  it("concatenates every chunk without a byte limit", async () => {
    const { stream } = chunkedStream([Buffer.from("ab"), new Uint8Array(), Buffer.from("cd")]);
    expect(await streamToBuffer(stream)).toEqual(Buffer.from("abcd"));
  });

  it("returns an empty buffer for an empty stream with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([new Uint8Array()]);
    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps nothing, reports overflow, and cancels an open source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const { cancel, stream } = chunkedStream([Buffer.from("a")], { open: true });
    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not report overflow when the stream exactly fills the budget", async () => {
    const onOverflow = vi.fn();
    const { stream } = chunkedStream([Buffer.from("ab"), Buffer.from("cd")]);
    expect(await streamToBuffer(stream, { maxBytes: 4, onOverflow })).toEqual(Buffer.from("abcd"));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("cuts at the exact byte budget even inside a multi-byte UTF-8 sequence", async () => {
    const onOverflow = vi.fn();
    const euro = Buffer.from("\u20AC\u20AC");
    const { stream } = chunkedStream([euro.subarray(0, 3), euro.subarray(3)]);
    const buffer = await streamToBuffer(stream, { maxBytes: 4, onOverflow });
    expect(buffer).toEqual(euro.subarray(0, 4));
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });
});

describe("bufferToStream", () => {
  it.each([new Uint8Array(), Buffer.from("caf\u00E9 \u{1F600}")])(
    "round-trips %j through streamToBuffer",
    async (input) => {
      expect(await streamToBuffer(bufferToStream(input))).toEqual(Buffer.from(input));
    },
  );
});
