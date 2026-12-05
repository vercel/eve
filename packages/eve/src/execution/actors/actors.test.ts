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
});
