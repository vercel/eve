import { describe, expect, it } from "vitest";

import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import { OPEN_TURN_SCHEMA_VERSION, type OpenTurn } from "#execution/session/open-turn.js";
import {
  deleteObsoleteHistoryChunks,
  readSessionRecord,
  SESSION_RECORD_VERSION,
  writeSessionRecord,
} from "#execution/session/record.js";
import type { HarnessModelMessage } from "#harness/messages.js";

function makeCheckpoint(history: HarnessModelMessage[]): SessionCheckpoint {
  return {
    version: SESSION_CHECKPOINT_VERSION,
    admittedDeliveryKeys: ["k1"],
    history,
    serializedContext: { "eve.agent": "demo" },
    sessionState: {
      snapshot: {
        session: {
          version: 1,
          state: { session: { status: "idle" } } as never,
        },
      },
      stream: { lastSeq: 0, lines: [] },
    } as never,
    sessionTimeoutMs: 60_000,
  };
}

const msg = (text: string): HarnessModelMessage => ({ role: "user", content: text }) as never;

function createInMemoryHistoryChunkStore() {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    get: async (k: string) => entries.get(k),
    put: async (k: string, v: Uint8Array) => {
      entries.set(k, v);
    },
    delete: async (k: string) => {
      entries.delete(k);
    },
  };
}

describe("chunked SessionRecord", () => {
  it("appends only new history messages on subsequent steps (O(1) writes)", async () => {
    const chunks = createInMemoryHistoryChunkStore();

    const first = await writeSessionRecord({
      sessionId: "sess-1",
      generation: 1,
      throughSeq: 1,
      checkpoint: makeCheckpoint([msg("one"), msg("two")]),
      chunks,
    });
    expect(first.head.version).toBe(SESSION_RECORD_VERSION);
    expect(first.head.historyChunks).toHaveLength(1);
    expect(first.writtenChunkIds).toHaveLength(1);
    expect(first.obsoleteChunkIds).toEqual([]);
    expect(chunks.entries.size).toBe(1);

    const second = await writeSessionRecord({
      sessionId: "sess-1",
      generation: 2,
      throughSeq: 2,
      previous: first.head,
      checkpoint: makeCheckpoint([msg("one"), msg("two"), msg("three")]),
      chunks,
    });
    expect(second.head.historyChunks).toHaveLength(2);
    expect(second.head.historyChunks[0]).toEqual(first.head.historyChunks[0]);
    expect(second.writtenChunkIds).toHaveLength(1);
    expect(second.obsoleteChunkIds).toEqual([]);
    expect(chunks.entries.size).toBe(2);

    const loaded = await readSessionRecord({
      sessionId: "sess-1",
      head: second.head,
      chunks,
    });
    expect(loaded.checkpoint.history).toEqual([msg("one"), msg("two"), msg("three")]);
    expect(loaded.recovery).toBeUndefined();
    expect(() => {
      (loaded.checkpoint.history[0] as { content: string }).content = "edited";
    }).toThrow(TypeError);
  });

  it("rewrites and reports obsolete chunks after compaction without deleting before commit", async () => {
    const chunks = createInMemoryHistoryChunkStore();

    const turn1 = await writeSessionRecord({
      sessionId: "sess-compact",
      generation: 1,
      throughSeq: 1,
      checkpoint: makeCheckpoint([msg("a"), msg("b")]),
      chunks,
    });
    const turn2 = await writeSessionRecord({
      sessionId: "sess-compact",
      generation: 2,
      throughSeq: 2,
      previous: turn1.head,
      checkpoint: makeCheckpoint([msg("a"), msg("b"), msg("c")]),
      chunks,
    });
    expect(chunks.entries.size).toBe(2);

    const compacted = await writeSessionRecord({
      sessionId: "sess-compact",
      generation: 3,
      throughSeq: 3,
      previous: turn2.head,
      checkpoint: makeCheckpoint([msg("summary(a,b,c)")]),
      chunks,
    });
    expect(compacted.head.historyChunks).toHaveLength(1);
    expect(compacted.obsoleteChunkIds).toHaveLength(2);
    expect(chunks.entries.size).toBe(3);

    await deleteObsoleteHistoryChunks("sess-compact", compacted.obsoleteChunkIds, chunks);
    expect(chunks.entries.size).toBe(1);

    const loaded = await readSessionRecord({
      sessionId: "sess-compact",
      head: compacted.head,
      chunks,
    });
    expect(loaded.checkpoint.history).toEqual([msg("summary(a,b,c)")]);
  });

  it("preserves OpenTurn across compatible versions and cancels only the open turn on schema drift", async () => {
    const chunks = createInMemoryHistoryChunkStore();
    const open: OpenTurn = { at: "step" };

    const written = await writeSessionRecord({
      sessionId: "sess-drift",
      generation: 1,
      throughSeq: 1,
      open,
      checkpoint: makeCheckpoint([msg("hello")]),
      chunks,
    });
    expect(written.head.openVersion).toBe(OPEN_TURN_SCHEMA_VERSION);

    const sameVersion = await readSessionRecord({
      sessionId: "sess-drift",
      head: written.head,
      chunks,
    });
    expect(sameVersion.open).toEqual(open);
    expect(sameVersion.recovery).toBeUndefined();

    const driftedHead = { ...written.head, openVersion: 999 };
    const recovered = await readSessionRecord({
      sessionId: "sess-drift",
      head: driftedHead,
      chunks,
    });
    expect(recovered.open).toBeUndefined();
    expect(recovered.recovery?.kind).toBe("cancel-open-turn");
    expect(recovered.checkpoint.history).toEqual([msg("hello")]);
  });

  it("preserves URL and Uint8Array attachments in history chunks and coalesces past maxHistoryChunks", async () => {
    const chunks = createInMemoryHistoryChunkStore();
    const attachmentMsg: HarnessModelMessage = {
      role: "user",
      content: [
        { type: "file", mediaType: "image/png", data: new URL("https://example.com/a.png") },
        { type: "file", mediaType: "application/octet-stream", data: new Uint8Array([9, 8, 7]) },
      ],
    } as never;

    const first = await writeSessionRecord({
      sessionId: "sess-serde",
      generation: 1,
      throughSeq: 1,
      checkpoint: makeCheckpoint([attachmentMsg]),
      chunks,
      maxHistoryChunks: 2,
    });
    const second = await writeSessionRecord({
      sessionId: "sess-serde",
      generation: 2,
      throughSeq: 2,
      previous: first.head,
      checkpoint: makeCheckpoint([attachmentMsg, msg("two")]),
      chunks,
      maxHistoryChunks: 2,
    });
    expect(second.head.historyChunks).toHaveLength(2);

    const coalesced = await writeSessionRecord({
      sessionId: "sess-serde",
      generation: 3,
      throughSeq: 3,
      previous: second.head,
      checkpoint: makeCheckpoint([attachmentMsg, msg("two"), msg("three")]),
      chunks,
      maxHistoryChunks: 2,
    });
    expect(coalesced.head.historyChunks).toHaveLength(1);
    expect(coalesced.obsoleteChunkIds).toHaveLength(2);
    await deleteObsoleteHistoryChunks("sess-serde", coalesced.obsoleteChunkIds, chunks);

    const loaded = await readSessionRecord({
      sessionId: "sess-serde",
      head: coalesced.head,
      chunks,
    });
    const firstMessage = loaded.checkpoint.history[0];
    expect(firstMessage?.role).toBe("user");
    const parts = Array.isArray(firstMessage?.content)
      ? (firstMessage.content as readonly { data: unknown }[])
      : [];
    expect(parts[0]!.data).toBeInstanceOf(URL);
    expect((parts[0]!.data as URL).href).toBe("https://example.com/a.png");
    expect(parts[1]!.data).toBeInstanceOf(Uint8Array);
    expect([...(parts[1]!.data as Uint8Array)]).toEqual([9, 8, 7]);

    (parts[0]!.data as URL).searchParams.set("mutated", "1");
    (parts[1]!.data as Uint8Array)[0] = 42;

    const reloaded = await readSessionRecord({
      sessionId: "sess-serde",
      head: coalesced.head,
      chunks,
    });
    const reloadedParts = Array.isArray(reloaded.checkpoint.history[0]?.content)
      ? (reloaded.checkpoint.history[0]!.content as readonly { data: unknown }[])
      : [];
    expect((reloadedParts[0]!.data as URL).href).toBe("https://example.com/a.png");
    expect([...(reloadedParts[1]!.data as Uint8Array)]).toEqual([9, 8, 7]);
  });
});
