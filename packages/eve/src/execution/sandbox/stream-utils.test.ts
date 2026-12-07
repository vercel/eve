import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("combines binary chunks at the exact byte limit without reporting overflow", async () => {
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
    expect(stream.locked).toBe(false);
  });

  it("keeps only the bytes that fit from the overflowing chunk and cancels the stream", async () => {
    const onOverflow = vi.fn();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
      },
      cancel,
    });

    await expect(streamToBuffer(stream, { maxBytes: 3, onOverflow })).resolves.toEqual(
      Buffer.from([1, 2, 3]),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("keeps no bytes when a nonempty stream has a zero-byte limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.close();
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 0 })).resolves.toEqual(Buffer.alloc(0));
  });

  it("propagates a stream error and releases the reader lock", async () => {
    const error = new Error("read failed");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    });

    await expect(streamToBuffer(stream)).rejects.toBe(error);
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("emits only the bytes in a sliced view and then closes", async () => {
    const bytes = Uint8Array.of(1, 0, 255, 2).subarray(1, 3);
    const reader = bufferToStream(bytes).getReader();

    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(0, 255) });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });
});
