import { mock } from "node:test";

let store = new Map<string, unknown>();

export function resetTestState(): void {
  store = new Map<string, unknown>();
}

mock.module("eve/context", {
  exports: {
    defineState<T>(name: string, initial: () => T) {
      return {
        get(): T {
          if (!store.has(name)) store.set(name, initial());
          return store.get(name) as T;
        },
        update(fn: (current: T) => T): void {
          const current = store.has(name) ? (store.get(name) as T) : initial();
          store.set(name, fn(current));
        },
      };
    },
  },
});
