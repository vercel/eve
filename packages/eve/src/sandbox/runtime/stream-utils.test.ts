import { describe, expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

function chunkStream(chunks: readonly Uint8Array[]): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
    cancel,
  });
  return { stream, cancel };
}

const bytes = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));

describe("streamToBuffer", () => {
  it("concatenates every chunk without a byte limit", async () => {
    const { stream } = chunkStream([bytes("ab"), bytes(""), bytes("😀")]);
    expect((await streamToBuffer(stream)).toString("utf8")).toBe("ab😀");
  });

  it.each([
    ["an empty stream", [], 0],
    ["only empty chunks", [bytes(""), bytes("")], 0],
    ["chunks that exactly fill the limit", [bytes("ab"), bytes("cd")], 4],
  ])("does not overflow for %s", async (_name, chunks, maxBytes) => {
    const { stream, cancel } = chunkStream(chunks);
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(stream, { maxBytes, onOverflow });
    expect(buffer.byteLength).toBe(maxBytes);
    expect(onOverflow).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps nothing and cancels the source with a zero byte budget", async () => {
    const { stream, cancel } = chunkStream([bytes("a"), bytes("b")]);
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(stream, { maxBytes: 0, onOverflow });
    expect(buffer.byteLength).toBe(0);
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("keeps exactly the first maxBytes bytes across chunk boundaries", async () => {
    const { stream, cancel } = chunkStream([bytes("abc"), bytes("def"), bytes("ghi")]);
    const onOverflow = vi.fn();
    const buffer = await streamToBuffer(stream, { maxBytes: 5, onOverflow });
    expect(buffer.toString("utf8")).toBe("abcde");
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("caps raw bytes even when the limit splits a multi-byte code point", async () => {
    const source = Buffer.from("a😀", "utf8");
    const { stream } = chunkStream([new Uint8Array(source)]);
    const buffer = await streamToBuffer(stream, { maxBytes: 3 });
    expect(buffer.equals(source.subarray(0, 3))).toBe(true);
  });
});

describe("bufferToStream", () => {
  it.each([
    ["an empty buffer", ""],
    ["multi-byte text", "é€😀"],
  ])("round-trips %s through streamToBuffer", async (_name, value) => {
    const buffer = await streamToBuffer(bufferToStream(bytes(value)));
    expect(buffer.toString("utf8")).toBe(value);
  });
});
