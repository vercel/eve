import { describe, expect, it, vi } from "vitest";

import {
  createStoredLineStore,
  drainPendingLines,
  storedLineCount,
  streamStoredEvents,
} from "#hosts/fenced/session-lines.js";
import { createInitialSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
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

  it("continues a legacy pre-outbox stream with a gap after its highest stored sequence", async () => {
    const storage = createMemoryStorage();
    await storage.cas("lines:session-gap/c/000000000000", null, "a");
    await storage.cas("lines:session-gap/c/000000000002", null, "c");

    await expect(storedLineCount(storage, "session-gap")).resolves.toBe(3);
    await expect(storedLineCount(storage, "session-empty")).resolves.toBe(0);
  });

  it("drains a committed line idempotently but fails loudly when its slot holds a different line", async () => {
    const storage = createMemoryStorage();
    const record = {
      ...createInitialSessionRecord("session-drain", 0),
      nextLineSeq: 1,
      pendingLines: [{ encoded: "committed", seq: 0 }],
    };
    await drainPendingLines(storage, "session-drain", record);
    await drainPendingLines(storage, "session-drain", record);
    await expect(storage.get("lines:session-drain/c/000000000000")).resolves.toMatchObject({
      value: "committed",
    });

    await expect(
      drainPendingLines(storage, "session-drain", {
        ...record,
        pendingLines: [{ encoded: "different", seq: 0 }],
      }),
    ).rejects.toThrow('Session "session-drain" already stores a different line at sequence 0');
  });

  it("refreshes an already drained prefix without rewriting lines and rejects conflicting bytes", async () => {
    const storage = createMemoryStorage();
    const store = createStoredLineStore(storage);
    const record = {
      ...createInitialSessionRecord("live", 0),
      nextLineSeq: 1,
      pendingLines: [{ encoded: encodeText("saved"), seq: 0 }],
    };
    const key = sessionStorageKey(record.sessionId);
    await storage.cas(key, null, JSON.stringify(record));
    await store.drain(record);
    const writes = vi.spyOn(storage, "cas");
    await store.refresh(record.sessionId);
    expect(writes).not.toHaveBeenCalled();

    record.pendingLines[0]!.encoded = encodeText("conflict");
    await storage.cas(key, (await storage.get(key))!.version, JSON.stringify(record));
    await expect(store.refresh(record.sessionId)).rejects.toThrow("different line at sequence 0");
  });

  it("coalesces refreshes without losing a commit made during the first read", async () => {
    const db = createMemoryStorage();
    const store = createStoredLineStore(db);
    const id = "burst";
    await store.prepare(id);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const get = vi.spyOn(db, "get").mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return undefined;
    });
    const first = store.refresh(id);
    await started.promise;
    await db.cas(
      sessionStorageKey(id),
      null,
      JSON.stringify({
        ...createInitialSessionRecord(id, 1),
        nextLineSeq: 1,
        linesClosed: true,
        pendingLines: [{ encoded: encodeText("last"), seq: 0 }],
      }),
    );
    const queued = Array.from({ length: 5 }, () => store.refresh(id));
    resume.resolve();
    await Promise.all([first, ...queued]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(await chunksOf(store.readable(id))).toEqual(["last"]);
  });

  it("delivers live progress to followers after the lines it followed, without storing it", async () => {
    const storage = createMemoryStorage();
    const store = createStoredLineStore(storage);
    const fact = (type: "session.ended" | "session.started", at: string) =>
      encodeLineBytes({ at, facts: [{ data: {}, type }] });
    await store.append("session-live", fact("session.started", "2026-10-01T00:00:00.000Z"));

    const live: { readonly line: number; readonly type: string }[] = [];
    const following = (async () => {
      for await (const event of streamStoredEvents(store, "session-live", { follow: true })) {
        live.push({ line: event.meta.position.line, type: event.type });
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.emitProgress("session-live", [
      { data: { delta: "Hi", partId: "part-1" }, type: "content.delta" },
    ]);
    await store.append("session-live", fact("session.ended", "2026-10-01T00:00:01.000Z"));
    await store.close("session-live");
    await following;

    expect(live).toEqual([
      { line: 0, type: "session.started" },
      { line: 0, type: "content.delta" },
      { line: 1, type: "session.ended" },
    ]);
    await expect(storage.list("lines:session-live/c/")).resolves.toHaveLength(2);
    const replayed: string[] = [];
    for await (const event of streamStoredEvents(store, "session-live", { follow: false })) {
      replayed.push(event.type);
    }
    expect(replayed).toEqual(["session.started", "session.ended"]);
  });

  it("serves same-process drained lines from memory without storage.get and stops cleanly at a gap on cold reads", async () => {
    const storage = createMemoryStorage();
    const getSpy = vi.spyOn(storage, "get");
    const store = createStoredLineStore(storage);
    const makeEncoded = (at: string, type: "session.ended" | "session.started") =>
      Buffer.from(encodeLineBytes({ at, facts: [{ data: {}, type }] })).toString("base64");

    await store.drain({
      ...createInitialSessionRecord("session-cached", 0),
      linesClosed: true,
      nextLineSeq: 2,
      pendingLines: [
        { encoded: makeEncoded("2026-10-01T00:00:00.000Z", "session.started"), seq: 0 },
        { encoded: makeEncoded("2026-10-01T00:00:01.000Z", "session.ended"), seq: 1 },
      ],
    });
    getSpy.mockClear();

    const cachedEvents: string[] = [];
    for await (const event of streamStoredEvents(store, "session-cached", { follow: true })) {
      cachedEvents.push(event.type);
    }
    expect(cachedEvents).toEqual(["session.started", "session.ended"]);
    expect(getSpy).not.toHaveBeenCalled();

    const gapStorage = createMemoryStorage();
    await gapStorage.cas("lines:session-cold-gap/c/000000000000", null, encodeText("first\n"));
    await gapStorage.cas("lines:session-cold-gap/c/000000000002", null, encodeText("third\n"));
    const coldStore = createStoredLineStore(gapStorage);
    await expect(chunksOf(coldStore.readable("session-cold-gap"))).resolves.toEqual(["first\n"]);
  });

  it("pins live tails owned by an active readable stream across LRU pressure", async () => {
    const storage = createMemoryStorage();
    const store = createStoredLineStore(storage);
    await store.drain({
      ...createInitialSessionRecord("session-pinned", 0),
      nextLineSeq: 1,
      pendingLines: [{ encoded: encodeText("line-0\n"), seq: 0 }],
    });

    const textDecoder = new TextDecoder();
    const reader = store.readable("session-pinned").getReader();
    const first = await reader.read();
    expect(textDecoder.decode(first.value)).toBe("line-0\n");

    for (let i = 0; i < 600; i += 1) {
      await store.drain({
        ...createInitialSessionRecord(`session-churn-${i}`, 0),
        linesClosed: true,
        nextLineSeq: 1,
        pendingLines: [{ encoded: encodeText(`churn-${i}\n`), seq: 0 }],
      });
    }

    const waitingSecond = reader.read();
    await store.drain({
      ...createInitialSessionRecord("session-pinned", 1),
      linesClosed: true,
      nextLineSeq: 2,
      pendingLines: [{ encoded: encodeText("line-1\n"), seq: 1 }],
    });
    const second = await waitingSecond;
    expect(textDecoder.decode(second.value)).toBe("line-1\n");
    expect((await reader.read()).done).toBe(true);
  });

  it("recovers a partially drained checkpoint with newly staged lines even if the batch reports a rollback", async () => {
    const storage = createMemoryStorage();
    const sessionId = "session-retry";
    const record = {
      ...createInitialSessionRecord(sessionId, 0),
      nextLineSeq: 2,
      pendingLines: [
        { encoded: encodeText("first\n"), seq: 0 },
        { encoded: encodeText("second\n"), seq: 1 },
      ],
    };
    const cas = storage.cas.bind(storage);
    vi.spyOn(storage, "cas")
      .mockImplementationOnce(cas)
      .mockRejectedValueOnce(new Error("Storage unavailable"));
    await expect(drainPendingLines(storage, sessionId, record)).rejects.toThrow(
      "Storage unavailable",
    );
    await expect(storedLineCount(storage, sessionId)).resolves.toBe(1);

    storage.casMany = async (ops) => {
      const existing = await Promise.all(ops.map(({ key }) => storage.get(key)));
      return existing.some((entry) => entry !== undefined)
        ? ops.map(() => ({ ok: false }))
        : Promise.all(
            ops.map(({ key, expectedVersion, value }) => cas(key, expectedVersion, value)),
          );
    };
    const checkpoint = {
      ...record,
      linesClosed: true,
      nextLineSeq: 3,
      pendingLines: [...record.pendingLines, { encoded: encodeText("third\n"), seq: 2 }],
    };
    await storage.cas(sessionStorageKey(sessionId), null, JSON.stringify(checkpoint));

    const reader = createStoredLineStore(storage);
    await expect(chunksOf(reader.readable(sessionId))).resolves.toEqual([
      "first\n",
      "second\n",
      "third\n",
    ]);
    await expect(storedLineCount(storage, sessionId)).resolves.toBe(3);
    await expect(storage.get(`lines:${sessionId}/closed`)).resolves.toMatchObject({
      value: "closed",
    });
  });

  it("batches pending line writes through optional storage.casMany while preserving conflict detection", async () => {
    const inner = createMemoryStorage();
    let casCalls = 0;
    let casManyCalls = 0;
    const storage = {
      ...inner,
      cas: async (key: string, expectedVersion: string | null, value: string) => {
        casCalls += 1;
        return inner.cas(key, expectedVersion, value);
      },
      casMany: async (
        ops: readonly {
          readonly key: string;
          readonly expectedVersion: string | null;
          readonly value: string;
        }[],
      ) => {
        casManyCalls += 1;
        return Promise.all(ops.map((op) => inner.cas(op.key, op.expectedVersion, op.value)));
      },
    };

    const pendingLines = [
      { encoded: encodeText("l0\n"), seq: 0 },
      { encoded: encodeText("l1\n"), seq: 1 },
      { encoded: encodeText("l2\n"), seq: 2 },
    ];
    await drainPendingLines(storage, "s-batch", {
      ...createInitialSessionRecord("s-batch", 0),
      nextLineSeq: 3,
      pendingLines,
    });
    expect(casManyCalls).toBe(1);
    expect(casCalls).toBe(0);
    await expect(storedLineCount(storage, "s-batch")).resolves.toBe(3);

    await drainPendingLines(storage, "s-batch", {
      ...createInitialSessionRecord("s-batch", 0),
      nextLineSeq: 4,
      pendingLines: [...pendingLines, { encoded: encodeText("l3\n"), seq: 3 }],
    });
    expect(casManyCalls).toBe(2);
    expect(casCalls).toBe(3);
    await expect(storedLineCount(storage, "s-batch")).resolves.toBe(4);

    await expect(
      drainPendingLines(storage, "s-batch", {
        ...createInitialSessionRecord("s-batch", 0),
        nextLineSeq: 3,
        pendingLines: [
          { encoded: encodeText("l0\n"), seq: 0 },
          { encoded: encodeText("corrupted\n"), seq: 1 },
        ],
      }),
    ).rejects.toThrow(/already stores a different line at sequence 1/);
  });
});

function encodeText(text: string): string {
  return Buffer.from(encoder.encode(text)).toString("base64");
}
