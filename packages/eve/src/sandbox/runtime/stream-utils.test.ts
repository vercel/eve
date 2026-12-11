import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "./stream-utils.js";

describe("streamToBuffer", () => {
  it.each([
    { name: "empty stream with no budget", text: "", maxBytes: 0 },
    { name: "nonempty stream exactly at the byte limit", text: "é", maxBytes: 2 },
  ])("does not report overflow for an $name", async ({ text, maxBytes }) => {
    const onOverflow = vi.fn();
    const stream = bufferToStream(Buffer.from(text));

    expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(Buffer.from(text));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a zero-byte budget", maxBytes: 0, expected: [] },
    { name: "a limit within the second chunk", maxBytes: 2, expected: [0x61, 0xc3] },
  ])("keeps raw bytes and cancels after overflowing $name", async ({ maxBytes, expected }) => {
    const cancel = vi.fn();
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from("a"));
        controller.enqueue(Buffer.from("é"));
      },
      cancel,
    });

    expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(Buffer.from(expected));
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });
});
