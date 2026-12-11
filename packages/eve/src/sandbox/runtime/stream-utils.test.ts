import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "./stream-utils.js";

function byteStream(chunks: Uint8Array[], cancel?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel,
  });
}

describe("streamToBuffer", () => {
  it("preserves split UTF-8 bytes at the exact limit without reporting overflow", async () => {
    const bytes = Buffer.from("A😀");
    const onOverflow = vi.fn();
    const stream = byteStream([bytes.subarray(0, 3), bytes.subarray(3)]);

    expect(await streamToBuffer(stream, { maxBytes: 5, onOverflow })).toEqual(bytes);
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it("keeps only the budgeted bytes and cancels on overflow", async () => {
    const cancel = vi.fn();
    const onOverflow = vi.fn();
    const stream = byteStream([Uint8Array.of(1), Uint8Array.of(2, 3), Uint8Array.of(4)], cancel);

    expect(await streamToBuffer(stream, { maxBytes: 2, onOverflow })).toEqual(Buffer.of(1, 2));
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it.each([
    { name: "empty", bytes: new Uint8Array(), overflow: false },
    { name: "non-empty", bytes: Uint8Array.of(1), overflow: true },
  ])("returns no bytes for $name input at zero budget", async ({ bytes, overflow }) => {
    const onOverflow = vi.fn();
    expect(await streamToBuffer(bufferToStream(bytes), { maxBytes: 0, onOverflow })).toEqual(
      Buffer.alloc(0),
    );
    expect(onOverflow).toHaveBeenCalledTimes(overflow ? 1 : 0);
  });
});
