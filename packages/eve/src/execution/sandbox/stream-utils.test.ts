import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("keeps all chunks when their total exactly matches the byte limit", async () => {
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

  it("keeps only the bytes that fit and releases the reader even if cancellation fails", async () => {
    const onOverflow = vi.fn();
    const cancel = vi.fn(() => Promise.reject(new Error("cancel failed")));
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

  it("returns an empty buffer when a nonempty chunk exceeds a zero-byte limit", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(42));
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 0, onOverflow })).resolves.toEqual(
      Buffer.alloc(0),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it("propagates a read error and releases the reader", async () => {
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
  it("emits only the supplied view's bytes and then closes", async () => {
    const view = Uint8Array.of(1, 0, 255, 2).subarray(1, 3);
    const reader = bufferToStream(view).getReader();

    expect(await reader.read()).toEqual({ value: Uint8Array.of(0, 255), done: false });
    expect((await reader.read()).done).toBe(true);
  });
});
