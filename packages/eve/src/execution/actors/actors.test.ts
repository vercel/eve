import { defineActorsConformanceSuite } from "#execution/actors/actors.conformance.js";
import { memoryActors } from "#execution/actors/memory.js";
import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";

defineActorsConformanceSuite("memory()", () => memoryActors());

defineActorsConformanceSuite("store(kv) minimal 4-method", () =>
  storeActors(createMemorySessionStorage({ cas: false, subscribe: false }), { pollIntervalMs: 5 }),
);

defineActorsConformanceSuite("store(kv) CAS + subscribe", () =>
  storeActors(createMemorySessionStorage({ cas: true, subscribe: true })),
);
