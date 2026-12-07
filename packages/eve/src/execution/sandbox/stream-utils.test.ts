import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("preserves binary bytes in order across chunks at the exact limit", async () => {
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

  it("returns an empty buffer when the stream closes without a chunk", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    await expect(streamToBuffer(stream)).resolves.toEqual(Buffer.alloc(0));
  });

  it("keeps the prefix of an overflowing chunk even if cancellation fails", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4, 5));
      },
      cancel,
    });

    await expect(streamToBuffer(stream, { maxBytes: 4, onOverflow })).resolves.toEqual(
      Buffer.from([1, 2, 3, 4]),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("treats a zero-byte limit as a cap, not as unlimited", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
        controller.close();
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 0, onOverflow })).resolves.toEqual(
      Buffer.alloc(0),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it("propagates a read error and releases the stream lock", async () => {
    const failure = new Error("read failed");
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(failure);
      },
    });

    await expect(streamToBuffer(stream)).rejects.toBe(failure);
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("emits only the bytes in the supplied view and then closes", async () => {
    const view = Uint8Array.of(1, 0, 255, 2).subarray(1, 3);
    const reader = bufferToStream(view).getReader();

    await expect(reader.read()).resolves.toEqual({ done: false, value: Uint8Array.of(0, 255) });
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined });
  });
});
