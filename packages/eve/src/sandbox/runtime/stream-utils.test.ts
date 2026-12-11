import { describe, expect, it } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkedStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly state: { cancelled: boolean; pulled: number };
} {
  const state = { cancelled: false, pulled: 0 };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      state.pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, stream };
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("streamToBuffer", () => {
  it("returns an empty buffer for an empty stream", async () => {
    const result = await streamToBuffer(chunkedStream([]).stream);
    expect(result.byteLength).toBe(0);
  });

  it("concatenates every chunk without a budget, including empty chunks", async () => {
    const { stream } = chunkedStream([bytes("ab"), new Uint8Array(0), bytes("cd")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("abcd");
  });

  it("keeps nothing and reports overflow under a zero budget", async () => {
    let overflows = 0;
    const { state, stream } = chunkedStream([bytes("abc"), bytes("def")]);
    const result = await streamToBuffer(stream, { maxBytes: 0, onOverflow: () => overflows++ });
    expect(result.byteLength).toBe(0);
    expect(overflows).toBe(1);
    expect(state.cancelled).toBe(true);
  });

  it("does not report overflow for an empty stream under a zero budget", async () => {
    let overflows = 0;
    const result = await streamToBuffer(chunkedStream([]).stream, {
      maxBytes: 0,
      onOverflow: () => overflows++,
    });
    expect(result.byteLength).toBe(0);
    expect(overflows).toBe(0);
  });

  it("does not report overflow when the stream exactly fills the budget", async () => {
    let overflows = 0;
    const { state, stream } = chunkedStream([bytes("ab"), bytes("cd")]);
    const result = await streamToBuffer(stream, { maxBytes: 4, onOverflow: () => overflows++ });
    expect(result.toString("utf8")).toBe("abcd");
    expect(overflows).toBe(0);
    expect(state.cancelled).toBe(false);
  });

  it("keeps the budgeted prefix across chunks and stops reading", async () => {
    let overflows = 0;
    const { state, stream } = chunkedStream([bytes("abc"), bytes("def"), bytes("ghi")]);
    const result = await streamToBuffer(stream, { maxBytes: 5, onOverflow: () => overflows++ });
    expect(result.toString("utf8")).toBe("abcde");
    expect(overflows).toBe(1);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(3);
  });

  it("cuts at the exact byte budget even inside a multi-byte character", async () => {
    const encoded = bytes("a😀b");
    const result = await streamToBuffer(chunkedStream([encoded]).stream, { maxBytes: 3 });
    expect([...result]).toEqual([...encoded.subarray(0, 3)]);
    expect(new TextDecoder().decode(result)).toBe("a\uFFFD");
  });

  it("reassembles multi-byte characters split across chunks", async () => {
    const encoded = bytes("€😀");
    const chunks = [encoded.subarray(0, 1), encoded.subarray(1, 5), encoded.subarray(5)];
    const result = await streamToBuffer(chunkedStream(chunks).stream);
    expect(result.toString("utf8")).toBe("€😀");
  });

  it("releases the reader lock after reading", async () => {
    const { stream } = chunkedStream([bytes("abc")]);
    await streamToBuffer(stream, { maxBytes: 1 });
    expect(stream.locked).toBe(false);
  });
});

describe("bufferToStream", () => {
  it("round-trips bytes, including empty input", async () => {
    expect((await streamToBuffer(bufferToStream(bytes("é😀")))).toString("utf8")).toBe("é😀");
    expect((await streamToBuffer(bufferToStream(new Uint8Array(0)))).byteLength).toBe(0);
  });
});
