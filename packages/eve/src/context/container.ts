import { type ContextAccessor, type ContextKey, resolveKey } from "#context/key.js";
import { LocalDevRequestKey, type LocalDevRequestProvenance } from "#context/keys.js";
import { eveGlobal } from "#shared/eve-global.js";
import { nodeBuiltin } from "#shared/node-runtime.js";

export interface AlsContext extends ContextAccessor {
  readonly localDevRequest?: LocalDevRequestProvenance;
  delete<T>(key: ContextKey<T>): boolean;
  entries(): Iterable<readonly [ContextKey<unknown>, unknown]>;
  setVirtualContext<T>(key: ContextKey<T>, value: T): void;
}

export class ContextContainer implements AlsContext {
  private readonly _durableValues = new Map<string, unknown>();
  private readonly _virtualValues = new Map<string, unknown>();

  constructor(input?: { readonly localDevRequest?: LocalDevRequestProvenance }) {
    const localDevRequest =
      input !== undefined && Object.hasOwn(input, "localDevRequest")
        ? input.localDevRequest
        : contextStorage.getStore()?.localDevRequest;
    if (localDevRequest !== undefined) {
      this._durableValues.set(LocalDevRequestKey.name, localDevRequest);
    }
  }

  get localDevRequest(): LocalDevRequestProvenance | undefined {
    return this.get(LocalDevRequestKey);
  }

  get<T>(key: ContextKey<T>): T | undefined {
    if (this._virtualValues.has(key.name)) {
      return this._virtualValues.get(key.name) as T;
    }
    return this._durableValues.get(key.name) as T | undefined;
  }

  require<T>(key: ContextKey<T>): T {
    if (!this.has(key)) {
      throw new Error(`Context key "${key.name}" is not set.`);
    }
    return this.get(key) as T;
  }

  has<T>(key: ContextKey<T>): boolean {
    return this._virtualValues.has(key.name) || this._durableValues.has(key.name);
  }

  set<T>(key: ContextKey<T>, valueOrUpdater: T | ((current: T | undefined) => T)): T {
    const value =
      typeof valueOrUpdater === "function"
        ? (valueOrUpdater as (current: T | undefined) => T)(this.get(key))
        : valueOrUpdater;
    this._durableValues.set(key.name, value);
    return value;
  }

  ensure<T>(key: ContextKey<T>, create: () => T): T {
    if (this.has(key)) {
      return this.require(key);
    }
    return this.set(key, create());
  }

  delete<T>(key: ContextKey<T>): boolean {
    const deletedDurable = this._durableValues.delete(key.name);
    const deletedVirtual = this._virtualValues.delete(key.name);
    return deletedDurable || deletedVirtual;
  }

  clearVirtualContext(): void {
    this._virtualValues.clear();
  }

  setVirtualContext<T>(key: ContextKey<T>, value: T): void {
    this._virtualValues.set(key.name, value);
  }

  *entries(): Generator<readonly [ContextKey<unknown>, unknown]> {
    for (const [name, value] of this._durableValues) {
      const key = resolveKey(name);
      if (key !== undefined) {
        yield [key, value] as const;
      }
    }
  }
}

interface ContextScope {
  readonly context: AlsContext | undefined;
  readonly values?: ReadonlyMap<symbol, unknown>;
}

interface ScopeStorage<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
  suspend?<R>(fn: () => R): R;
}

interface AsyncContextGlobals {
  readonly AsyncLocalStorage?: new <T>() => ScopeStorage<T>;
  readonly AsyncContext?: {
    readonly Variable: new <T>() => { get(): T | undefined; run<R>(value: T, fn: () => R): R };
  };
}

function scopesConflict(incoming: unknown, active: unknown): boolean {
  const a = incoming as {
    readonly context?: unknown;
    readonly values?: ReadonlyMap<symbol, unknown>;
  };
  const b = active as {
    readonly context?: unknown;
    readonly values?: ReadonlyMap<symbol, unknown>;
  };
  if (a?.context !== undefined && b?.context !== undefined && a.context !== b.context) {
    return true;
  }
  if (a?.values !== undefined && b?.values !== undefined) {
    for (const [key, value] of a.values) {
      if (b.values.has(key) && b.values.get(key) !== value) return true;
    }
  }
  return false;
}

export function createFallbackScopeStorage<T>(): ScopeStorage<T> {
  const stack: { active: boolean; readonly id: number; readonly store: T; pending: boolean }[] = [];
  let nextId = 0;
  return {
    getStore: () => stack.at(-1)?.store,
    run(store, fn) {
      if (stack.some((entry) => entry.pending && scopesConflict(store, entry.store))) {
        throw new Error(
          "Concurrent async context scopes require native AsyncLocalStorage or TC39 AsyncContext.",
        );
      }
      const frame = { active: true, id: (nextId += 1), pending: false, store };
      stack.push(frame);
      const pop = () => {
        frame.active = false;
        frame.pending = false;
        const index = stack.lastIndexOf(frame);
        if (index !== -1) stack.splice(index, 1);
      };
      try {
        const result = fn();
        frame.pending = result instanceof Promise;
        return frame.pending
          ? ((result as Promise<unknown>).finally(pop) as typeof result)
          : result;
      } finally {
        if (!frame.pending) pop();
      }
    },
    suspend(fn) {
      const saved = stack.splice(0, stack.length);
      const restore = () => {
        for (const frame of saved) {
          if (frame.active) stack.push(frame);
        }
      };
      let asyncResult = false;
      try {
        const result = fn();
        asyncResult = result instanceof Promise;
        return asyncResult
          ? ((result as Promise<unknown>).finally(restore) as typeof result)
          : result;
      } finally {
        if (!asyncResult) restore();
      }
    },
  };
}

export const hasNativeAsyncContext: boolean = (() => {
  const globals = globalThis as AsyncContextGlobals;
  return (
    (globals.AsyncLocalStorage ?? nodeBuiltin("node:async_hooks")?.AsyncLocalStorage) !==
      undefined || globals.AsyncContext !== undefined
  );
})();

function createScopeStorage<T>(): ScopeStorage<T> {
  const globals = globalThis as AsyncContextGlobals;
  const NativeStorage =
    globals.AsyncLocalStorage ?? nodeBuiltin("node:async_hooks")?.AsyncLocalStorage;
  if (NativeStorage !== undefined) return new NativeStorage<T>();
  if (globals.AsyncContext !== undefined) {
    const variable = new globals.AsyncContext.Variable<T>();
    return { getStore: () => variable.get(), run: (store, fn) => variable.run(store, fn) };
  }
  return createFallbackScopeStorage<T>();
}

const storage = eveGlobal("eve.context-storage", () => createScopeStorage<ContextScope>());
export const contextStorage = {
  getStore: (): AlsContext | undefined => storage.getStore()?.context,
  run: <T>(context: AlsContext, fn: () => T): T => {
    const parent = storage.getStore();
    return storage.run(
      parent?.values === undefined ? { context } : { context, values: parent.values },
      fn,
    );
  },
};

export function contextScopeValue<T>(key: symbol): T | undefined {
  return storage.getStore()?.values?.get(key) as T | undefined;
}

export function withContextScopeValue<T>(key: symbol, value: unknown, fn: () => T): T {
  const parent = storage.getStore();
  const values = new Map(parent?.values);
  values.set(key, value);
  return storage.run({ context: parent?.context, values }, fn);
}

export function withoutActiveContextScope<T>(fn: () => T): T {
  return storage.suspend !== undefined ? storage.suspend(fn) : fn();
}

export function loadContext(): AlsContext {
  const ctx = contextStorage.getStore();
  if (ctx === undefined) {
    throw new Error(
      "No active eve context. " +
        "Call this function only from code eve runs, such as tools, hooks, channel handlers, and model callbacks.",
    );
  }
  return ctx;
}
