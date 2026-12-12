import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "./stream-utils.js";

describe("streamToBuffer", () => {
  it("does not report overflow when the stream exactly fills the byte budget", async () => {
    const onOverflow = vi.fn();
    const stream = bufferToStream(Buffer.from("é"));

    await expect(streamToBuffer(stream, { maxBytes: 2, onOverflow })).resolves.toEqual(
      Buffer.from("é"),
    );
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it.each([
    [0, []],
    [2, [1, 2]],
  ] as const)(
    "keeps only the first %i raw bytes and cancels on overflow",
    async (maxBytes, expected) => {
      const cancel = vi.fn();
      const onOverflow = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(1));
          controller.enqueue(Uint8Array.of(2, 3));
        },
        cancel,
      });

      await expect(streamToBuffer(stream, { maxBytes, onOverflow })).resolves.toEqual(
        Buffer.from(expected),
      );
      expect(onOverflow).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    },
  );

  it("accepts empty input at a zero-byte budget without reporting overflow", async () => {
    const onOverflow = vi.fn();
    await expect(
      streamToBuffer(bufferToStream(Buffer.alloc(0)), { maxBytes: 0, onOverflow }),
    ).resolves.toEqual(Buffer.alloc(0));
    expect(onOverflow).not.toHaveBeenCalled();
  });
});
