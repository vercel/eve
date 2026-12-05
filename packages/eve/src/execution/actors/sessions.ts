import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
  type SessionStorage,
} from "#execution/actors/session-storage.js";
import { storeActors, type StoreActorsOptions } from "#execution/actors/store-actors.js";
import type { Sessions } from "#platform/entities.js";

export interface StoreSessionsOptions extends StoreActorsOptions {
  readonly wake?: Sessions["wake"];
}

export function storeSessions(
  storage: SessionStorage,
  options: StoreSessionsOptions = {},
): Sessions {
  return {
    actors: storeActors(storage, options),
    chunks: historyChunkStoreFromStorage(storage),
    ...(options.wake !== undefined && { wake: options.wake }),
  };
}

export function memorySessions(options?: StoreSessionsOptions): Sessions {
  return storeSessions(createMemorySessionStorage({ cas: true, subscribe: true }), options);
}
