import { describe, expect, it, vi } from "vitest";

import { EveAttachmentError } from "#attachments/errors.js";
import {
  assertWithinLimit,
  limitedFetch,
  readBoundedBytes,
  readLimitedBytes,
} from "#attachments/limited-read.js";

const MB = 1024 * 1024;

function streamed(total: number, chunk: number): Response {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close();
      const size = Math.min(chunk, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size));
    },
  });
  return new Response(body);
}

describe("readLimitedBytes", () => {
  it("fills one buffer of the declared length instead of concatenating chunks", async () => {
    const total = 3 * MB + 5;
    const body = streamed(total, 64 * 1024).body!;
    const response = new Response(body, { headers: { "content-length": String(total) } });
    const concat = vi.spyOn(Buffer, "concat");
    try {
      const bytes = await readLimitedBytes(response, 25 * MB, "test");
      expect(bytes.byteLength).toBe(total);
      expect(concat).not.toHaveBeenCalled();
    } finally {
      concat.mockRestore();
    }
  });

  it("returns the right bytes when the body is shorter or longer than declared", async () => {
    const short = new Response("hello", { headers: { "content-length": "5" } });
    expect((await readLimitedBytes(short, 100, "test")).toString()).toBe("hello");

    const stream = (text: string, declared: number) =>
      new Response(new Blob([text]).stream(), { headers: { "content-length": String(declared) } });
    expect((await readLimitedBytes(stream("hel", 10), 100, "test")).toString()).toBe("hel");
    expect((await readLimitedBytes(stream("hello world", 5), 100, "test")).toString()).toBe(
      "hello world",
    );
    await expect(readLimitedBytes(stream("hello world", 5), 8, "test")).rejects.toThrow(
      "upload limit",
    );

    const chunkedOverflow = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from("hel"));
          controller.enqueue(Buffer.from("lo "));
          controller.enqueue(Buffer.from("world"));
          controller.close();
        },
      }),
      { headers: { "content-length": "4" } },
    );
    expect((await readLimitedBytes(chunkedOverflow, 100, "test")).toString()).toBe("hello world");
  });

  it("releases unused allocation when a body ends shorter than Content-Length", async () => {
    const response = new Response(new Blob(["hel"]).stream(), {
      headers: { "content-length": String(MB) },
    });
    const bytes = await readLimitedBytes(response, 25 * MB, "test");
    expect(bytes.toString()).toBe("hel");
    expect(bytes.byteLength).toBe(3);
    expect(bytes.buffer.byteLength).toBe(3);
  });

  it("does not allocate the declared length for an empty body", async () => {
    const alloc = vi.spyOn(Buffer, "alloc");
    try {
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        { headers: { "content-length": String(MB) } },
      );
      const bytes = await readLimitedBytes(response, 25 * MB, "test");
      expect(bytes.byteLength).toBe(0);
      expect(alloc).not.toHaveBeenCalledWith(MB);
    } finally {
      alloc.mockRestore();
    }
  });

  it("does not preallocate from Content-Length by default in readBoundedBytes", async () => {
    const alloc = vi.spyOn(Buffer, "alloc");
    try {
      const response = new Response(new Blob(["hel"]).stream(), {
        headers: { "content-length": String(MB) },
      });
      const bytes = await readBoundedBytes(response, 25 * MB, () => new Error("over"));
      expect(bytes.toString()).toBe("hel");
      expect(alloc).not.toHaveBeenCalledWith(MB);
    } finally {
      alloc.mockRestore();
    }
  });

  it("reads a body within the limit", async () => {
    const bytes = await readLimitedBytes(new Response("hello"), 5, "test");
    expect(bytes.toString()).toBe("hello");
  });

  it("refuses a body whose declared length is over the limit before reading it", async () => {
    const response = new Response(new Uint8Array(10), {
      headers: { "content-length": "26214401" },
    });
    await expect(readLimitedBytes(response, 25 * MB, "test")).rejects.toThrow(
      new EveAttachmentError({
        adapterKind: "test",
        kind: "resolver-threw",
        message: "it is over the 25 MB upload limit.",
      }),
    );
  });

  it("stops a large body without a declared length once it passes the limit", async () => {
    let pulled = 0;
    const response = streamed(30 * MB, MB);
    const counting = new Response(
      response.body!.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      ),
    );

    await expect(readLimitedBytes(counting, 25 * MB, "test")).rejects.toThrow(
      "it is over the 25 MB upload limit.",
    );
    expect(pulled).toBeLessThanOrEqual(27 * MB);
  });
});

describe("assertWithinLimit", () => {
  it("fails bytes over the limit", () => {
    expect(() => assertWithinLimit(new Uint8Array(6), 5, "test")).toThrow(EveAttachmentError);
    expect(() => assertWithinLimit(new Uint8Array(5), 5, "test")).not.toThrow();
  });
});

describe("limitedFetch", () => {
  it("fails a body that passes the limit while the caller reads it", async () => {
    const fetch = limitedFetch(async () => streamed(30 * MB, MB), 25 * MB, "test");
    const response = await fetch("https://files.test/big");
    await expect(response.arrayBuffer()).rejects.toThrow("it is over the 25 MB upload limit.");
  });

  it("refuses a response whose declared length is over the limit", async () => {
    const fetch = limitedFetch(
      async () => new Response("x", { headers: { "content-length": String(30 * MB) } }),
      25 * MB,
      "test",
    );
    await expect(fetch("https://files.test/big")).rejects.toThrow(EveAttachmentError);
  });

  it("passes a body within the limit through", async () => {
    const fetch = limitedFetch(async () => new Response("hello"), 5, "test");
    expect(await (await fetch("https://files.test/small")).text()).toBe("hello");
  });
});
