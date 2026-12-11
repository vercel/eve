import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel,
  });
  return { stream, cancel };
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const result = await streamToBuffer(chunkedStream([]).stream);
    expect(result.byteLength).toBe(0);
  });

  it("concatenates chunks in order without a budget", async () => {
    const result = await streamToBuffer(chunkedStream([utf8("ab"), utf8("cd"), utf8("é")]).stream);
    expect(result.toString("utf8")).toBe("abcdé");
  });

  it("accepts empty chunks", async () => {
    const result = await streamToBuffer(chunkedStream([new Uint8Array(0), utf8("x")]).stream);
    expect(result.toString("utf8")).toBe("x");
  });

  it("does not overflow when the stream is exactly the byte budget", async () => {
    const onOverflow = vi.fn();
    const { stream, cancel } = chunkedStream([utf8("abc"), utf8("de")]);
    const result = await streamToBuffer(stream, { maxBytes: 5, onOverflow });
    expect(result.toString("utf8")).toBe("abcde");
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps nothing and cancels with a zero byte budget", async () => {
    const onOverflow = vi.fn();
    const { stream, cancel } = chunkedStream([utf8("abc"), utf8("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("does not overflow an empty stream with a zero byte budget", async () => {
    const onOverflow = vi.fn();
    const result = await streamToBuffer(chunkedStream([new Uint8Array(0)]).stream, {
      maxBytes: 0,
      onOverflow,
    });
    expect(result.byteLength).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("keeps the prefix that fits across chunks and overflows once", async () => {
    const onOverflow = vi.fn();
    const { stream, cancel } = chunkedStream([utf8("abc"), utf8("defg"), utf8("hij")]);
    const result = await streamToBuffer(stream, { maxBytes: 5, onOverflow });
    expect(result.toString("utf8")).toBe("abcde");
    expect(result.byteLength).toBe(5);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cuts on a byte boundary even inside a multi-byte UTF-8 character", async () => {
    const bytes = utf8("a😀");
    const result = await streamToBuffer(chunkedStream([bytes]).stream, { maxBytes: 3 });
    expect([...result]).toEqual([...bytes.subarray(0, 3)]);
    expect(result.toString("utf8")).toBe("a\uFFFD");
  });

  it("reassembles multi-byte characters split across chunks", async () => {
    const bytes = utf8("€😀");
    const result = await streamToBuffer(
      chunkedStream([bytes.subarray(0, 2), bytes.subarray(2, 5), bytes.subarray(5)]).stream,
    );
    expect(result.toString("utf8")).toBe("€😀");
  });

  it("releases the reader lock after reading", async () => {
    const { stream } = chunkedStream([utf8("abc")]);
    await streamToBuffer(stream, { maxBytes: 1 });
    expect(stream.locked).toBe(false);
  });

  it("ignores cancel failures after overflow", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(utf8("abcdef"));
      },
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const result = await streamToBuffer(stream, { maxBytes: 2 });
    expect(result.toString("utf8")).toBe("ab");
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes through streamToBuffer", async () => {
    const bytes = utf8("héllo 😀");
    const result = await streamToBuffer(bufferToStream(bytes));
    expect(result.toString("utf8")).toBe("héllo 😀");
  });

  it("produces an empty stream for an empty buffer", async () => {
    const result = await streamToBuffer(bufferToStream(new Uint8Array(0)));
    expect(result.byteLength).toBe(0);
  });
});
