import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

describe("streamToBuffer", () => {
  it("does not report overflow for an empty stream with a zero byte budget", async () => {
    const onOverflow = vi.fn();
    const stream = bufferToStream(new Uint8Array());
    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it("combines chunks up to an exact byte limit without reporting overflow", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0xc3));
        controller.enqueue(Uint8Array.of(0xa9));
        controller.close();
      },
    });
    expect(await streamToBuffer(stream, { maxBytes: 2, onOverflow })).toEqual(Buffer.from("é"));
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it.each([
    { maxBytes: 0, expected: Buffer.alloc(0) },
    { maxBytes: 1, expected: Buffer.of(0xc3) },
  ])(
    "reports overflow and cancels at a raw $maxBytes-byte limit",
    async ({ maxBytes, expected }) => {
      const onOverflow = vi.fn();
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("é"));
        },
        cancel,
      });
      expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(expected);
      expect(onOverflow).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    },
  );
});
