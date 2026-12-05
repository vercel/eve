import { describe, expect, it } from "vitest";

import { defineActorsConformanceSuite } from "#execution/actors/actors.conformance.js";
import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";

defineActorsConformanceSuite("store(kv) single-writer get/put/delete", () =>
  storeActors(createMemorySessionStorage({ cas: false, subscribe: false, getMany: false }), {
    pollIntervalMs: 5,
    singleWriter: true,
  }),
);

defineActorsConformanceSuite("store(kv) CAS + subscribe + getMany", () =>
  storeActors(createMemorySessionStorage({ cas: true, subscribe: true })),
);

describe("storeActors fencing guard", () => {
  it("refuses a store without compareAndSet unless singleWriter: true is explicitly set", () => {
    const minimal = createMemorySessionStorage({ cas: false, subscribe: false });
    expect(() => storeActors(minimal)).toThrow(/compareAndSet/);
    expect(() => storeActors(minimal, { singleWriter: true })).not.toThrow();
  });

  it("indexes active lease expiry even when a later application alarm is set", async () => {
    const actors = storeActors(createMemorySessionStorage({ cas: true, subscribe: true }));
    await actors.activate<{ step: number }>(
      "lease-vs-alarm",
      async (activation) => {
        await activation.checkpoint({
          state: { step: 1 },
          consumedThrough: 0,
          alarm: { at: 10_000, token: "session-timeout" },
        });
      },
      { lease: { token: "lease-1", now: 0, until: 1_000 } },
    );

    expect(await actors.dueAlarms!(500)).toEqual([]);
    expect(await actors.dueAlarms!(1_000)).toEqual(["lease-vs-alarm"]);
  });

  it("does not emit unhandledRejection when a restarted background stream drain fails", async () => {
    const base = createMemorySessionStorage({ cas: true, subscribe: true });
    let streamWrites = 0;
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondStarted!: () => void;
    const secondStartedPromise = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let releaseSecond!: () => void;
    const secondWrite = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const storage = {
      ...base,
      async compareAndSet(key: string, expected: Uint8Array | undefined, next: Uint8Array) {
        if (key.includes("/stream/")) {
          streamWrites += 1;
          if (streamWrites === 1) {
            await firstWrite;
          } else if (streamWrites === 2) {
            secondStarted();
            await secondWrite;
          } else if (streamWrites === 3) {
            throw new Error("boom on restarted drain");
          }
        }
        return await base.compareAndSet!(key, expected, next);
      },
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const actors = storeActors(storage);
      await actors.activate<{ step: number }>("drain-err", async (activation) => {
        const first = activation.flushLines([new Uint8Array([1])]);
        const second = activation.flushLines([new Uint8Array([2])]);
        const cp = activation.checkpoint({ state: { step: 1 }, consumedThrough: 0 });
        releaseFirst();
        await secondStartedPromise;
        const third = activation.flushLines([new Uint8Array([3])]);
        releaseSecond();
        await Promise.all([first, second, cp, third]);
        await new Promise((resolve) => setTimeout(resolve, 10));
        await expect(
          activation.checkpoint({ state: { step: 2 }, consumedThrough: 0 }),
        ).rejects.toThrow("boom on restarted drain");
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
