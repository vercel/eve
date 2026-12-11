import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[], onCancel?: () => void) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    cancel: onCancel,
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

const bytes = (...values: number[]) => new Uint8Array(values);

describe("streamToBuffer", () => {
  it("concatenates every chunk without a byte limit", async () => {
    const buffer = await streamToBuffer(chunkedStream([bytes(1, 2), bytes(), bytes(3)]));
    expect([...buffer]).toEqual([1, 2, 3]);
  });

  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(chunkedStream([]), { maxBytes: 0, onOverflow });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("does not overflow when the stream ends exactly at the limit", async () => {
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(chunkedStream([bytes(1, 2), bytes(3, 4)]), {
      maxBytes: 4,
      onOverflow,
    });
    expect([...buffer]).toEqual([1, 2, 3, 4]);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps the prefix, signals overflow once, and cancels the source", async () => {
    const onOverflow = vi.fn();
    const onCancel = vi.fn();
    const buffer = await streamToBuffer(
      chunkedStream([bytes(1, 2), bytes(3, 4, 5), bytes(6)], onCancel),
      { maxBytes: 3, onOverflow },
    );
    expect([...buffer]).toEqual([1, 2, 3]);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("keeps nothing with a zero byte budget", async () => {
    const onOverflow = vi.fn();
    const onCancel = vi.fn();
    const buffer = await streamToBuffer(chunkedStream([bytes(1)], onCancel), {
      maxBytes: 0,
      onOverflow,
    });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("cuts at the byte limit even inside a multi-byte UTF-8 sequence", async () => {
    const buffer = await streamToBuffer(bufferToStream(Buffer.from("a😀", "utf8")), {
      maxBytes: 3,
    });
    expect([...buffer]).toEqual([0x61, 0xf0, 0x9f]);
  });

  it("releases the reader lock after reading", async () => {
    const stream = chunkedStream([bytes(1)]);
    await streamToBuffer(stream);
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const source = bytes(0, 255, 10, 13);
    expect([...(await streamToBuffer(bufferToStream(source)))]).toEqual([...source]);
  });

  it("emits a single empty chunk for an empty buffer", async () => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of bufferToStream(bytes())) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.byteLength).toBe(0);
  });
});
