import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

describe("streamToBuffer", () => {
  it("treats an empty stream with a zero-byte budget as complete", async () => {
    const stream = bufferToStream(new Uint8Array());
    const onOverflow = vi.fn();

    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it("joins bytes across chunks without reporting overflow at an exact fit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xf0, 0x9f));
        controller.enqueue(Uint8Array.of(0x99, 0x82));
        controller.close();
      },
    });
    const onOverflow = vi.fn();

    expect(await streamToBuffer(stream, { maxBytes: 4, onOverflow })).toEqual(Buffer.from("🙂"));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it.each([
    { maxBytes: 0, kept: [] },
    { maxBytes: 3, kept: [1, 2, 3] },
  ])("cancels on overflow with a $maxBytes-byte budget", async ({ maxBytes, kept }) => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
      },
      cancel,
    });
    const onOverflow = vi.fn();

    expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(Buffer.from(kept));
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });
});
