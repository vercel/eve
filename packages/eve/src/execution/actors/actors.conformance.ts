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

      expect((await actors.readState("stream-actor"))?.alarm).toEqual({
        at: 1000,
        token: "wake-1",
      });

      await actors.activate<{ step: number }>("stream-actor", async (act) => {
        await act.flushLines([utf8Bytes("line-2")]);
        await act.complete({ state: { step: 2 }, consumedThrough: 0 });
      });

      await tailPromise;
      expect(collected).toEqual(["line-1", "line-2"]);
      expect((await actors.readState("stream-actor"))?.alarm).toBeUndefined();
    });

    it("skips a claim while another holder's lease is live and claims once it lapses", async () => {
      const actors = createActors();
      const lease = (now: number) => ({ lease: { token: "lease", now, until: now + 100 } });
      expect(await actors.activate("leased", async () => {}, lease(1_000))).toBe(true);
      expect((await actors.readState("leased"))?.alarm).toBeUndefined();
      let ran = false;
      expect(
        await actors.activate(
          "leased",
          async () => {
            ran = true;
          },
          lease(1_050),
        ),
      ).toBe(false);
      expect(ran).toBe(false);
      expect(await actors.activate("leased", async () => {}, lease(1_200))).toBe(true);
    });

    it("makes lines queued without waiting durable before the next checkpoint lands", async () => {
      const actors = createActors();
      await actors.activate<{ n: number }>("queued", async (act) => {
        void act.flushLines([utf8Bytes("one")]);
        void act.flushLines([utf8Bytes("two"), utf8Bytes("three")]);
        await act.checkpoint({ state: { n: 1 }, consumedThrough: 0 });
        expect((await actors.readStream("queued")).map(utf8String)).toEqual([
          "one",
          "two",
          "three",
        ]);
      });
    });

    it("assigns every concurrent delivery its own contiguous seq", async () => {
      const actors = createActors();
      const delivered = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          actors.deliver("busy", { kind: "msg", payload: `m${index}` }),
        ),
      );
      expect(delivered.map((d) => d.seq).toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

      await actors.activate<{ seen: number }>("busy", async (act) => {
        const items = await act.readInbox(0);
        expect(items.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);
        await act.checkpoint({ state: { seen: 6 }, consumedThrough: 6 });
      });
      expect((await actors.deliver("busy", { kind: "msg", payload: "late" })).seq).toBe(7);
    });

    it("resumes the stream after lines an earlier writer flushed without checkpointing", async () => {
      const actors = createActors();
      await expect(
        actors.activate<{ n: number }>("resume", async (act) => {
          await act.flushLines([utf8Bytes("a"), utf8Bytes("b")]);
          throw new Error("crash after flush");
        }),
      ).rejects.toThrow("crash after flush");
      await actors.activate<{ n: number }>("resume", async (act) => {
        await act.flushLines([utf8Bytes("c")]);
        await act.checkpoint({ state: { n: 1 }, consumedThrough: 0 });
      });
      expect((await actors.readStream("resume")).map(utf8String)).toEqual(["a", "b", "c"]);
      expect((await actors.readStream("resume", 2)).map(utf8String)).toEqual(["c"]);
    });
  });
}
