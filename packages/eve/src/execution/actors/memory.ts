import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors, type StoreActorsOptions } from "#execution/actors/store-actors.js";
import type { Actors } from "#execution/actors/types.js";

export function memoryActors(options: StoreActorsOptions = {}): Actors {
  return storeActors(createMemorySessionStorage({ cas: true, subscribe: true }), options);
}
