import { describe, expect, it } from "vitest";

import { TakenOverError, type Actors } from "#execution/actors/types.js";
import { utf8Bytes, utf8String } from "#shared/bytes.js";

export function defineActorsConformanceSuite(name: string, createActors: () => Actors): void {
  describe(`Actors conformance (${name})`, () => {
    it("delivers inbox envelopes in monotonic order and commits state + consumedThrough atomically", async () => {
      const actors = createActors();
      const first = await actors.deliver("a1", { kind: "msg", payload: "one" });
      const second = await actors.deliver("a1", { kind: "msg", payload: "two" });
      expect(first.seq).toBe(1);
      expect(second.seq).toBe(2);

      await actors.activate<{ count: number }>("a1", async (act) => {
        const items = await act.readInbox(act.consumedThrough);
        expect(items.map((i) => i.payload)).toEqual(["one", "two"]);
        await act.checkpoint({ state: { count: items.length }, consumedThrough: items[1]!.seq });
      });

      const snap = await actors.readState<{ count: number }>("a1");
      expect(snap).toMatchObject({
        state: { count: 2 },
        consumedThrough: 2,
        generation: 1,
        status: "active",
      });
    });

    it("fences a stale writer on both checkpoint() and flushLines() with TakenOverError", async () => {
      const actors = createActors();
      let releaseFirst!: () => void;
      const firstEntered = new Promise<void>((resolve) => {
        void actors.activate<{ owner: string }>("fenced", async (act) => {
          await act.checkpoint({ state: { owner: "first" }, consumedThrough: 0 });
          resolve();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
          await expect(act.flushLines([utf8Bytes("stale-line")])).rejects.toBeInstanceOf(
            TakenOverError,
          );
          await expect(
            act.checkpoint({ state: { owner: "stale" }, consumedThrough: 1 }),
          ).rejects.toBeInstanceOf(TakenOverError);
        });
      });

      await firstEntered;

      await actors.activate<{ owner: string }>("fenced", async (act) => {
        expect(act.generation).toBe(2);
        await act.flushLines([utf8Bytes("winner-line")]);
        await act.checkpoint({ state: { owner: "second" }, consumedThrough: 0 });
      });

      releaseFirst();
      await new Promise((r) => setTimeout(r, 10));

      const snap = await actors.readState<{ owner: string }>("fenced");
      expect(snap?.state).toEqual({ owner: "second" });
      const lines = await actors.readStream("fenced");
      expect(lines.map(utf8String)).toEqual(["winner-line"]);
    });

    it("re-delivers uncheckpointed inbox items after a crash before checkpoint", async () => {
      const actors = createActors();
      await actors.deliver("crash", { kind: "msg", payload: "survive" });

      await expect(
        actors.activate<{ seen: string[] }>("crash", async (act) => {
          const items = await act.readInbox(act.consumedThrough);
          expect(items).toHaveLength(1);
          throw new Error("simulated crash before checkpoint");
        }),
      ).rejects.toThrow("simulated crash before checkpoint");

      await actors.activate<{ seen: string[] }>("crash", async (act) => {
        const items = await act.readInbox(act.consumedThrough);
        expect(items.map((i) => i.payload)).toEqual(["survive"]);
        await act.checkpoint({ state: { seen: ["survive"] }, consumedThrough: items[0]!.seq });
      });

      const snap = await actors.readState<{ seen: string[] }>("crash");
      expect(snap?.state).toEqual({ seen: ["survive"] });
    });

    it("tails flushed lines until completion and tracks alarms", async () => {
      const actors = createActors();
      const collected: string[] = [];

      const tailPromise = (async () => {
        for await (const line of actors.tail("stream-actor")) {
          collected.push(utf8String(line));
        }
      })();

      await actors.activate<{ step: number }>("stream-actor", async (act) => {
        await act.flushLines([utf8Bytes("line-1")]);
        await act.checkpoint({
          state: { step: 1 },
          consumedThrough: 0,
          alarm: { at: 1000, token: "wake-1" },
        });
      });

      expect(await actors.dueAlarms(500)).toEqual([]);
      expect(await actors.dueAlarms(1000)).toEqual([
        { actorId: "stream-actor", alarm: { at: 1000, token: "wake-1" } },
      ]);

      await actors.activate<{ step: number }>("stream-actor", async (act) => {
        await act.flushLines([utf8Bytes("line-2")]);
        await act.complete({ state: { step: 2 }, consumedThrough: 0 });
      });

      await tailPromise;
      expect(collected).toEqual(["line-1", "line-2"]);
      expect(await actors.dueAlarms(2000)).toEqual([]);
    });
  });
}
