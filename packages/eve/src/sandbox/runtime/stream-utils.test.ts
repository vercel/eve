import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

describe("streamToBuffer", () => {
  it("accepts an empty stream at a zero-byte limit without reporting overflow", async () => {
    const onOverflow = vi.fn();
    const stream = bufferToStream(new Uint8Array());

    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it.each([0, 3])("keeps at most %i raw bytes and cancels on overflow", async (maxBytes) => {
    const cancel = vi.fn();
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0x61));
        controller.enqueue(Uint8Array.of(0xf0, 0x9f, 0x99, 0x82));
      },
      cancel,
    });

    const expected = maxBytes === 0 ? Buffer.alloc(0) : Buffer.from([0x61, 0xf0, 0x9f]);
    expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(expected);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });
});
