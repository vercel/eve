import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(
  chunks: readonly Uint8Array[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index];
      index += 1;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
    cancel() {
      onCancel?.();
    },
  });
}

function bytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "utf8"));
}

describe("streamToBuffer", () => {
  it("concatenates every chunk without a budget", async () => {
    const stream = chunkedStream([bytes("ab"), bytes(""), bytes("cd")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abcd");
    expect(stream.locked).toBe(false);
  });

  it("returns an empty buffer for an empty stream", async () => {
    const onOverflow = vi.fn();
    const result = await streamToBuffer(chunkedStream([]), { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps nothing and cancels the source with a zero budget", async () => {
    const onOverflow = vi.fn();
    const onCancel = vi.fn();
    const stream = chunkedStream([bytes("abc"), bytes("def")], onCancel);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it("tolerates empty chunks under a zero budget", async () => {
    const onOverflow = vi.fn();
    const result = await streamToBuffer(chunkedStream([bytes(""), bytes("")]), {
      maxBytes: 0,
      onOverflow,
    });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("does not overflow when the stream exactly fits the budget", async () => {
    const onOverflow = vi.fn();
    const result = await streamToBuffer(chunkedStream([bytes("abc"), bytes("de")]), {
      maxBytes: 5,
      onOverflow,
    });
    expect(result.toString("utf8")).toBe("abcde");
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps the budgeted prefix of an overflowing chunk", async () => {
    const onOverflow = vi.fn();
    const onCancel = vi.fn();
    const result = await streamToBuffer(chunkedStream([bytes("abc"), bytes("defg")], onCancel), {
      maxBytes: 5,
      onOverflow,
    });
    expect(result.toString("utf8")).toBe("abcde");
    expect(result.byteLength).toBe(5);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("cuts raw bytes even inside a multi-byte UTF-8 character", async () => {
    const result = await streamToBuffer(chunkedStream([bytes("a\u{1F600}")]), { maxBytes: 3 });
    expect([...result]).toEqual([0x61, 0xf0, 0x9f]);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const source = bytes("caf\u00e9 \u{1F600}");
    const result = await streamToBuffer(bufferToStream(source));
    expect(new Uint8Array(result)).toEqual(source);
  });

  it("round-trips an empty buffer", async () => {
    const result = await streamToBuffer(bufferToStream(new Uint8Array(0)));
    expect(result.byteLength).toBe(0);
  });
});
