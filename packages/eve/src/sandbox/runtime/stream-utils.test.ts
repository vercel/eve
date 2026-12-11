import { expect, it, vi } from "vitest";

import { bufferToStream, streamToBuffer } from "#sandbox/runtime/stream-utils.js";

it("collects an exact-budget byte stream without reporting overflow", async () => {
  const bytes = Uint8Array.of(0, 0xff, 0x80);
  const onOverflow = vi.fn();
  const result = await streamToBuffer(bufferToStream(bytes), { maxBytes: 3, onOverflow });

  expect(result).toEqual(Buffer.from(bytes));
  expect(onOverflow).not.toHaveBeenCalled();
});

it("returns the allowed byte prefix across chunks and cancels on overflow", async () => {
  const cancel = vi.fn();
  const onOverflow = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(0x61, 0xf0));
      controller.enqueue(Uint8Array.of(0x9f, 0x99, 0x82));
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

it.each([
  { bytes: [], overflows: false },
  { bytes: [0], overflows: true },
])("reports zero-budget overflow as $overflows", async ({ bytes, overflows }) => {
  const onOverflow = vi.fn();
  const result = await streamToBuffer(bufferToStream(Uint8Array.from(bytes)), {
    maxBytes: 0,
    onOverflow,
  });

  expect(result).toEqual(Buffer.alloc(0));
  expect(onOverflow).toHaveBeenCalledTimes(overflows ? 1 : 0);
});
