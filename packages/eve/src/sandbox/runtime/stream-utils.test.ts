import { expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "./stream-utils.js";

it.each([
  { text: "", maxBytes: 0 },
  { text: "é🙂", maxBytes: 6 },
])(
  "reads $text at the exact byte budget without signaling overflow",
  async ({ text, maxBytes }) => {
    const bytes = Buffer.from(text);
    const stream = bufferToStream(bytes);
    const onOverflow = vi.fn();

    expect(await streamToBuffer(stream, { maxBytes, onOverflow })).toEqual(bytes);
    expect(onOverflow).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  },
);

it("signals overflow on the first nonempty chunk at a zero-byte budget", async () => {
  const onOverflow = vi.fn();
  const stream = bufferToStream(Buffer.from("é"));

  expect(await streamToBuffer(stream, { maxBytes: 0, onOverflow })).toEqual(Buffer.alloc(0));
  expect(onOverflow).toHaveBeenCalledTimes(1);
});

it("keeps raw bytes across chunks and cancels the source when the budget is exceeded", async () => {
  const cancel = vi.fn();
  const onOverflow = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from("a"));
      controller.enqueue(Buffer.from("🙂"));
    },
    cancel,
  });

  expect(await streamToBuffer(stream, { maxBytes: 3, onOverflow })).toEqual(
    Buffer.from([0x61, 0xf0, 0x9f]),
  );
  expect(onOverflow).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(stream.locked).toBe(false);
});
