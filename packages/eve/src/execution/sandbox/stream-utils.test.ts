import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("returns an empty buffer for a stream that closes without data", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    await expect(streamToBuffer(stream)).resolves.toEqual(Buffer.alloc(0));
    expect(stream.locked).toBe(false);
  });

  it("keeps all chunks without reporting overflow when the total equals the limit", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 255));
        controller.enqueue(Uint8Array.of(128));
        controller.close();
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 3, onOverflow })).resolves.toEqual(
      Buffer.from([0, 255, 128]),
    );
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it.each([
    { maxBytes: 3, expected: [1, 2, 3] },
    { maxBytes: 2, expected: [1, 2] },
    { maxBytes: 0, expected: [] },
  ])(
    "keeps only the first $maxBytes bytes and cancels on overflow",
    async ({ maxBytes, expected }) => {
      const onOverflow = vi.fn();
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2));
          controller.enqueue(Uint8Array.of(3, 4));
        },
        cancel,
      });

      await expect(streamToBuffer(stream, { maxBytes, onOverflow })).resolves.toEqual(
        Buffer.from(expected),
      );
      expect(onOverflow).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    },
  );

  it("propagates a read error and releases the reader lock", async () => {
    const error = new Error("read failed");
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(error);
      },
    });

    await expect(streamToBuffer(stream)).rejects.toBe(error);
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("emits only the bytes in the supplied view and then closes", async () => {
    const input = Uint8Array.of(9, 0, 255, 9).subarray(1, 3);
    const reader = bufferToStream(input).getReader();

    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(0, 255) });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });
});
