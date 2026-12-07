import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";

describe("streamToBuffer", () => {
  it("collects binary chunks in order at the exact byte limit without signaling overflow", async () => {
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

  it.each([
    { maxBytes: 3, expected: [1, 2, 3] },
    { maxBytes: 0, expected: [] },
  ])("cancels an overflowing stream at a $maxBytes-byte limit", async ({ maxBytes, expected }) => {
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
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("propagates a read failure and releases the reader lock", async () => {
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
  it("emits only the bytes inside a typed array view and closes", async () => {
    const view = Uint8Array.of(1, 2, 3, 4).subarray(1, 3);
    const body = new Response(bufferToStream(view));

    await expect(body.bytes()).resolves.toEqual(Uint8Array.of(2, 3));
  });
});
