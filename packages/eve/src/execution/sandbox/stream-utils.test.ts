import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("keeps all chunks when their combined size exactly matches the cap", async () => {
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

  it("keeps only the part of the overflowing chunk that fits and cancels the stream", async () => {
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
  it("streams only the bytes inside a view and then closes", async () => {
    const bytes = Uint8Array.of(0x11, 0x00, 0xff, 0x22);
    const reader = bufferToStream(bytes.subarray(1, 3)).getReader();

    await expect(reader.read()).resolves.toEqual({
      done: false,
      value: Uint8Array.of(0x00, 0xff),
    });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });
});
