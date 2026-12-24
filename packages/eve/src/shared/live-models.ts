import { eveGlobal } from "#shared/eve-global.js";

export function liveRuntimeModelStore<T = unknown>(): Map<string, T> {
  return eveGlobal("eve.runtime.live-models", () => new Map<string, T>());
}

export function readLiveRuntimeModelObject(liveModelId: string): unknown {
  const store = liveRuntimeModelStore();
  const value = store.get(liveModelId);
  if (value !== undefined) {
    store.delete(liveModelId);
    store.set(liveModelId, value);
  }
  return value;
}
