import { describe, expect, it, vi } from "vitest";

import { createStoredLineStore, streamStoredEvents } from "#execution/core-actors/session-lines.js";
import { createMemoryStorage } from "#execution/core-actors/storage.js";
import { encodeLineBytes } from "#protocol/session-events/envelope.js";

const encoder = new TextEncoder();

async function chunksOf(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(decoder.decode(chunk));
  return chunks;
}

describe("the session line store over SessionStorage", () => {
  it("keeps each line as written, and follows a stream until its writer closes it", async () => {
    const store = createStoredLineStore(createMemoryStorage());
    const writer = store.open("session-alice").getWriter();
    const buffer = encoder.encode("alice\n");
    await writer.write(buffer);
    buffer.set(encoder.encode("bob!!\n"));
    await expect(store.tail("session-alice")).resolves.toBe(0);

    const following = chunksOf(store.readable("session-alice"));
    await writer.write(encoder.encode("carol\n"));
    await writer.close();

    await expect(following).resolves.toEqual(["alice\n", "carol\n"]);
    await expect(chunksOf(store.readable("session-alice", -1))).resolves.toEqual(["carol\n"]);
    await expect(store.assertReadable("session-bob")).rejects.toThrow(
      'Session "session-bob" has no stream here.',
    );
  });

  it.each(["write", "close"] as const)(
    "rejects a waiting reader when storage fails on %s",
    async (operation) => {
      const storage = createMemoryStorage();
      const store = createStoredLineStore(storage);
      const writer = store.open("session-alice").getWriter();
      const reader = store.readable("session-alice").getReader();
      const failure = new Error("Storage unavailable");
      vi.spyOn(storage, "cas").mockRejectedValueOnce(failure);

      const reading = reader.read().catch((reason: unknown) => reason);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        operation === "write" ? writer.write(encoder.encode("alice\n")) : writer.close(),
      ).rejects.toBe(failure);
      const stillWaiting = new Promise((resolve) => setImmediate(resolve, "Reader still waiting"));
      await expect(Promise.race([reading, stillWaiting])).resolves.toBe(failure);
    },
  );

  it("serves a stream another store wrote to the same storage, up to its last line", async () => {
    const storage = createMemoryStorage();
    const writer = createStoredLineStore(storage).open("session-alice").getWriter();
    await writer.write(encoder.encode("alice\n"));
    await writer.write(encoder.encode("bob\n"));

    const reader = createStoredLineStore(storage);
    await expect(reader.has("session-alice")).resolves.toBe(true);
    await expect(reader.tailInfo?.("session-alice")).resolves.toEqual({ tailIndex: 1 });
    await expect(chunksOf(reader.readable("session-alice", 1))).resolves.toEqual(["bob\n"]);
  });

  it("ends its readers and forgets the stream's lines when the stream expires", async () => {
    const storage = createMemoryStorage();
    const store = createStoredLineStore(storage);
    const writer = store.open("session-alice").getWriter();
    await writer.write(encoder.encode("alice\n"));
    const following = chunksOf(store.readable("session-alice"));
    await new Promise((resolve) => setImmediate(resolve));

    await store.expire("session-alice");

    await expect(following).resolves.toEqual(["alice\n"]);
    await expect(store.tail("session-alice")).rejects.toThrow(
      'Session "session-alice" has expired.',
    );
    await expect(storage.list("lines:session-alice/")).resolves.toEqual([]);
    await expect(createStoredLineStore(storage).has("session-alice")).resolves.toBe(false);
  });

  it("resumes appending across store instances and streams events cleanly with follow true/false", async () => {
    const storage = createMemoryStorage();
    const first = createStoredLineStore(storage);
    await first.append(
      "session-resume",
      encodeLineBytes({
        at: "2026-10-01T00:00:00.000Z",
        facts: [{ data: {}, type: "session.started" }],
      }),
    );

    const second = createStoredLineStore(storage);
    const live: string[] = [];
    const following = (async () => {
      for await (const event of streamStoredEvents(second, "session-resume", { follow: true })) {
        live.push(event.type);
      }
    })();

    await second.append(
      "session-resume",
      encodeLineBytes({
        at: "2026-10-01T00:00:01.000Z",
        facts: [{ data: { outcome: "completed" }, type: "session.ended" }],
      }),
    );
    await second.close("session-resume");
    await following;

    expect(live).toEqual(["session.started", "session.ended"]);

    const replayed: string[] = [];
    for await (const event of streamStoredEvents(createStoredLineStore(storage), "session-resume", {
      follow: false,
    })) {
      replayed.push(event.type);
    }
    expect(replayed).toEqual(["session.started", "session.ended"]);
  });
});
