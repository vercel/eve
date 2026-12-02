import { describe, expect, it } from "vitest";

import { defineActorsConformanceSuite } from "#execution/actors/actors.conformance.js";
import { memoryActors } from "#execution/actors/memory.js";
import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";

defineActorsConformanceSuite("memory()", () => memoryActors());

defineActorsConformanceSuite("store(kv) single-writer 4-method", () =>
  storeActors(createMemorySessionStorage({ cas: false, subscribe: false }), {
    pollIntervalMs: 5,
    singleWriter: true,
  }),
);

defineActorsConformanceSuite("store(kv) CAS + subscribe", () =>
  storeActors(createMemorySessionStorage({ cas: true, subscribe: true })),
);

describe("storeActors fencing guard", () => {
  it("refuses a store without compareAndSet unless singleWriter: true is explicitly set", () => {
    const minimal = createMemorySessionStorage({ cas: false, subscribe: false });
    expect(() => storeActors(minimal)).toThrow(/compareAndSet/);
    expect(() => storeActors(minimal, { singleWriter: true })).not.toThrow();
  });
});
