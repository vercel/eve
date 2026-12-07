import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("keeps all bytes in order when the stream ends exactly at the limit", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0x00, 0xff));
        controller.enqueue(Uint8Array.of(0x80));
        controller.close();
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 3, onOverflow })).resolves.toEqual(
      Buffer.from([0x00, 0xff, 0x80]),
    );
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it("keeps only the prefix of the overflowing chunk and cancels the stream", async () => {
    const cancel = vi.fn();
    const onOverflow = vi.fn();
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

  it("returns an empty buffer at a zero-byte limit even if cancellation fails", async () => {
    const onOverflow = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
      },
      cancel() {
        return Promise.reject(new Error("cancellation failed"));
      },
    });

    await expect(streamToBuffer(stream, { maxBytes: 0, onOverflow })).resolves.toEqual(
      Buffer.alloc(0),
    );
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("propagates read failures and releases the reader lock", async () => {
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
  it("emits only the bytes in a typed-array view and then closes", async () => {
    const view = Uint8Array.of(1, 2, 3, 4).subarray(1, 3);
    const reader = bufferToStream(view).getReader();

    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(2, 3) });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });
});
