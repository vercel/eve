import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("returns an empty buffer for a stream that closes without chunks", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    expect(await streamToBuffer(stream)).toEqual(Buffer.alloc(0));
  });

  it("keeps all bytes in order without overflow at the exact limit", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 255));
        controller.enqueue(Uint8Array.of(128));
        controller.close();
      },
    });

    expect(await streamToBuffer(stream, { maxBytes: 3, onOverflow })).toEqual(
      Buffer.from([0, 255, 128]),
    );
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps only the allowed prefix and releases the reader even if cancellation fails", async () => {
    const onOverflow = vi.fn();
    const cancel = vi.fn(async () => {
      throw new Error("cannot cancel source");
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 255));
        controller.enqueue(Uint8Array.of(128, 127));
      },
      cancel,
    });

    expect(await streamToBuffer(stream, { maxBytes: 3, onOverflow })).toEqual(
      Buffer.from([0, 255, 128]),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("notifies overflow without keeping any bytes when the limit is zero", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(255));
        controller.close();
      },
    });

    expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it("propagates read errors and releases the reader", async () => {
    const error = new Error("source failed");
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
    const view = Uint8Array.of(42, 0, 255, 42).subarray(1, 3);
    const reader = bufferToStream(view).getReader();

    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(0, 255) });
    expect((await reader.read()).done).toBe(true);
  });
});
