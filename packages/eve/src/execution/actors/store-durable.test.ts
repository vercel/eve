import { describe, expect, it } from "vitest";

import { createActorsInboxTransport } from "#execution/actors/actors-inbox-transport.js";
import {
  createActorsSessionHost,
  createActorsSessionWritable,
} from "#execution/actors/actors-session-host.js";
import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
} from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  actorIdForDeliveryAddress,
  createStoreDurableHost,
} from "#execution/actors/store-durable.js";
import { createSessionInbox } from "#execution/session-inbox/inbox.js";
import { readSessionRecord, type SessionRecordHead } from "#execution/session/record.js";
import { utf8Bytes, utf8String } from "#shared/bytes.js";

describe("createStoreDurableHost, actorsInboxTransport, and createActorsSessionHost", () => {
  it("routes deliver, runStatus, cancelRun, and lineStore reads over Actors", async () => {
    const actors = storeActors(createMemorySessionStorage());
    const durable = createStoreDurableHost({
      actors,
      createRuntime: (() => {
        throw new Error("unused");
      }) as never,
      subscriptions: {} as never,
    });

    await durable.deliver({ session: "s1" }, { kind: "user", text: "hi" });
    await durable.deliver({ hook: "h1" }, { ok: true });
    await durable.deliver({ signIn: "si1" }, { token: "abc" });
    expect(actorIdForDeliveryAddress({ session: "s1" })).toBe("session:s1");
    expect(actorIdForDeliveryAddress({ hook: "h1" })).toBe("hook:h1");
    expect(actorIdForDeliveryAddress({ signIn: "si1" })).toBe("signin:si1");

    expect(await durable.runStatus("session:s1")).toBe("not_found");

    await actors.activate<{ ok: boolean }>("session:s1", async (act) => {
      const transport = createActorsInboxTransport(act);
      const hook = transport.open("session:s1", { force: false, claimedAtStart: true });
      const iterator = hook[Symbol.asyncIterator]();
      const first = await iterator.next();
      expect(first.value).toEqual({ kind: "user", text: "hi" });
      await transport.dispose(hook);

      await act.flushLines([utf8Bytes('{"type":"hello"}\n')]);
      await act.complete({ state: { ok: true }, consumedThrough: 1 });
    });

    expect(await durable.runStatus("session:s1")).toBe("completed");
    expect(await durable.lineStore.tail("s1")).toBe(0);
    await durable.lineStore.assertReadable("s1");

    const reader = durable.lineStore.readable("s1").getReader();
    const lines: string[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      lines.push(utf8String(next.value));
    }
    expect(lines).toEqual(['{"type":"hello"}\n']);
  });

  it("persists chunked SessionRecord and flushes stream lines through createActorsSessionHost", async () => {
    const kv = createMemorySessionStorage({ cas: true, subscribe: true });
    const actors = storeActors(kv);
    const chunks = historyChunkStoreFromStorage(kv);

    await actors.activate<SessionRecordHead>("session:s2", async (act) => {
      const writable = createActorsSessionWritable(act);
      const writer = writable.getWriter();
      await writer.write(utf8Bytes('{"event":"turn.started"}\n'));
      await writer.close();

      const host = createActorsSessionHost({
        sessionId: "s2",
        activation: act,
        chunks,
        getObservedSeq: () => 3,
        sessionTimeoutMs: 60_000,
        admittedDeliveryKeys: () => ["d1"],
        turnHost: {
          runTurnStep: async () => {
            throw new Error("unused");
          },
          dispatchRuns: async () => {
            throw new Error("unused");
          },
          applyRunMessages: async () => {
            throw new Error("unused");
          },
        },
      });

      await host.record!({
        open: { at: "step" },
        handedOn: [],
        values: {
          history: [{ role: "user", content: "hello" } as never],
          serializedContext: {},
          sessionState: {
            snapshot: { session: { version: 1, state: { session: { status: "idle" } } } },
            stream: { lastSeq: 1, lines: [] },
          } as never,
        },
      });
    });

    const snap = await actors.readState<SessionRecordHead>("session:s2");
    expect(snap?.consumedThrough).toBe(3);
    const restored = await readSessionRecord({
      sessionId: "s2",
      head: snap!.state,
      chunks,
    });
    expect(restored.open).toEqual({ at: "step" });
    expect(restored.checkpoint.history).toEqual([{ role: "user", content: "hello" }]);
    const stream = await actors.readStream("session:s2");
    expect(stream.map(utf8String)).toEqual(['{"event":"turn.started"}\n']);
  });

  it("advances the observed cursor only when queued envelopes are dequeued from the inbox", async () => {
    const actors = storeActors(createMemorySessionStorage({ subscribe: true }));
    await actors.deliver("session:s3", {
      kind: "command",
      payload: { kind: "cancel", deliveryId: "d1" },
    });
    await actors.deliver("session:s3", {
      kind: "command",
      payload: { kind: "cancel", deliveryId: "d2" },
    });

    await actors.activate<SessionRecordHead>("session:s3", async (activation) => {
      let consumed = activation.consumedThrough;
      const transport = createActorsInboxTransport(activation, (seq) => {
        consumed = seq;
      });
      const inbox = createSessionInbox(transport);
      await inbox.claimSessionHook("session:s3");
      await inbox.whenPending();

      expect(consumed).toBe(0);

      const first = await inbox.next();
      expect(first).toEqual({ kind: "cancel", deliveryId: "d1" });
      expect(consumed).toBe(1);

      const second = await inbox.next();
      expect(second).toEqual({ kind: "cancel", deliveryId: "d2" });
      expect(consumed).toBe(2);

      await inbox.dispose();
    });
  });
});
