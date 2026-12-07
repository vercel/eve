import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("preserves chunk order without overflowing at the exact byte limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 255));
        controller.enqueue(Uint8Array.of(128));
        controller.close();
      },
    });
    const onOverflow = vi.fn();

    await expect(streamToBuffer(stream, { maxBytes: 3, onOverflow })).resolves.toEqual(
      Buffer.from([0, 255, 128]),
    );
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps only the fitting bytes and cancels the stream on overflow", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
        controller.enqueue(Uint8Array.of(5));
      },
      cancel,
    });
    const onOverflow = vi.fn();

    await expect(streamToBuffer(stream, { maxBytes: 3, onOverflow })).resolves.toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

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
  it("streams only the bytes in the supplied view and then closes", async () => {
    const bytes = Uint8Array.of(9, 0, 255, 9);
    const reader = bufferToStream(bytes.subarray(1, 3)).getReader();

    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(0, 255) });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });
});
