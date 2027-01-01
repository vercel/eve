import { type ContextAccessor, type ContextKey, resolveKey } from "#context/key.js";
import {
  AuthKey,
  LocalDevRequestKey,
  type LocalDevRequestProvenance,
  type SessionAuthContext,
} from "#context/keys.js";
import { eveGlobal } from "#shared/eve-global.js";
import { nodeBuiltin } from "#shared/node-runtime.js";

export interface AlsContext extends ContextAccessor {
  readonly localDevRequest?: LocalDevRequestProvenance;
  delete<T>(key: ContextKey<T>): boolean;
  entries(): Iterable<readonly [ContextKey<unknown>, unknown]>;
  setVirtualContext<T>(key: ContextKey<T>, value: T): void;
}

const CONTEXT_CONTAINER_BRAND = Symbol.for("eve.context-container");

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
    if (key.persistence === "virtual") {
      this._durableValues.delete(key.name);
      this._virtualValues.set(key.name, value);
    } else {
      this._durableValues.set(key.name, value);
    }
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

Object.defineProperty(ContextContainer.prototype, CONTEXT_CONTAINER_BRAND, { value: true });

export function isContextContainer(value: unknown): value is ContextContainer {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly [CONTEXT_CONTAINER_BRAND]?: unknown })[CONTEXT_CONTAINER_BRAND] === true
  );
}

interface ContextScope {
  readonly context: AlsContext | undefined;
  readonly values?: ReadonlyMap<symbol, unknown>;
}

export interface IsolatedAsyncContextOptions {
  readonly priority?: "foreground" | "background";
  readonly signal?: AbortSignal;
}

interface ScopeStorage<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
  suspend?<R>(fn: () => R, owner?: unknown): R;
  runExclusive?<R>(fn: () => Promise<R>, options?: IsolatedAsyncContextOptions): Promise<R>;
}

interface AsyncContextGlobals {
  readonly AsyncLocalStorage?: {
    new <T>(): ScopeStorage<T>;
    snapshot?(): <R>(fn: () => R) => R;
  };
  readonly AsyncContext?: {
    readonly Variable: new <T>() => { get(): T | undefined; run<R>(value: T, fn: () => R): R };
  };
}

const PARENT_CONTEXT = Symbol.for("eve.parent-context");

export function parentContextOf<T extends object>(ctx: T): T | undefined {
  if (!(PARENT_CONTEXT in ctx)) return undefined;
  const parent = (ctx as { readonly [PARENT_CONTEXT]?: T })[PARENT_CONTEXT];
  return parent === undefined || parent === ctx ? undefined : parent;
}

export function rootContextOf<T extends object>(ctx: T): T {
  let current: T = ctx;
  for (;;) {
    const parent = parentContextOf(current);
    if (parent === undefined) return current;
    current = parent;
  }
}

export function attachParentContext<T extends AlsContext>(child: T, parent: AlsContext): T {
  Object.defineProperty(child, PARENT_CONTEXT, { enumerable: false, value: parent });
  return child;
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
  if (a?.context !== undefined && b?.context !== undefined) {
    const rootA =
      typeof a.context === "object" && a.context !== null ? rootContextOf(a.context) : a.context;
    const rootB =
      typeof b.context === "object" && b.context !== null ? rootContextOf(b.context) : b.context;
    if (rootA !== rootB) return true;
  }
  if (a?.values !== undefined && b?.values !== undefined) {
    for (const [key, value] of a.values) {
      if (b.values.has(key) && b.values.get(key) !== value) return true;
    }
  }
  return false;
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError");
}

export function createFallbackScopeStorage<T>(): ScopeStorage<T> {
  const stack: {
    active: boolean;
    readonly id: number;
    readonly priority?: "foreground" | "background";
    readonly store: T;
    pending: boolean;
  }[] = [];
  const waiters: {
    readonly priority: "foreground" | "background";
    readonly wake: () => void;
  }[] = [];
  let nextId = 0;
  let wakeScheduled = false;
  const hasPending = () => stack.some((entry) => entry.pending);
  const wakeNext = () => {
    if (wakeScheduled || waiters.length === 0 || hasPending()) return;
    wakeScheduled = true;
    queueMicrotask(() => {
      wakeScheduled = false;
      if (!hasPending()) waiters.shift()?.wake();
    });
  };
  const enqueueWaiter = (
    priority: "foreground" | "background",
    signal: AbortSignal | undefined,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const entry = {
        priority,
        wake() {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(abortReasonOf(signal!));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          reject(abortReasonOf(signal));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (priority === "foreground") {
        let insertAt = waiters.length;
        for (let i = 0; i < waiters.length; i += 1) {
          if (waiters[i]!.priority === "background") {
            insertAt = i;
            break;
          }
        }
        waiters.splice(insertAt, 0, entry);
      } else {
        waiters.push(entry);
      }
    });
  const popFrame = (frame: (typeof stack)[number]) => {
    frame.active = false;
    frame.pending = false;
    const index = stack.lastIndexOf(frame);
    if (index !== -1) stack.splice(index, 1);
    wakeNext();
  };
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
      try {
        const result = fn();
        frame.pending = result instanceof Promise;
        return frame.pending
          ? ((result as Promise<unknown>).finally(() => popFrame(frame)) as typeof result)
          : result;
      } finally {
        if (!frame.pending) popFrame(frame);
      }
    },
    async runExclusive(fn, options) {
      const priority = options?.priority ?? "foreground";
      const signal = options?.signal;
      if (signal?.aborted) throw abortReasonOf(signal);
      while (hasPending()) {
        await enqueueWaiter(priority, signal);
        if (signal?.aborted) {
          wakeNext();
          throw abortReasonOf(signal);
        }
      }
      const guard = { active: true, id: (nextId += 1), pending: true, priority, store: {} as T };
      stack.push(guard);
      try {
        return await fn();
      } finally {
        popFrame(guard);
      }
    },
    suspend(fn, owner) {
      if (stack.length === 0) return fn();
      if (
        owner !== undefined &&
        !stack.some(
          (frame) =>
            frame.store === owner ||
            (typeof frame.store === "object" &&
              frame.store !== null &&
              "context" in frame.store &&
              (frame.store as { readonly context?: unknown }).context === owner),
        )
      ) {
        return fn();
      }
      const saved = stack.splice(0, stack.length);
      const priority =
        saved.find((frame) => frame.priority !== undefined)?.priority ?? "foreground";
      const restore = () => {
        for (const frame of saved) {
          if (frame.active) stack.push(frame);
        }
        wakeNext();
      };
      let asyncResult = false;
      try {
        const result = fn();
        asyncResult = result instanceof Promise;
        if (!asyncResult) return result;
        wakeNext();
        return (async () => {
          try {
            return await (result as Promise<unknown>);
          } finally {
            while (saved.some((frame) => frame.active) && hasPending()) {
              await enqueueWaiter(priority, undefined);
            }
            restore();
          }
        })() as typeof result;
      } finally {
        if (!asyncResult) restore();
      }
    },
  };
}

function resolveNativeAsyncLocalStorage(): AsyncContextGlobals["AsyncLocalStorage"] {
  const globals = globalThis as AsyncContextGlobals;
  return globals.AsyncLocalStorage ?? nodeBuiltin("node:async_hooks")?.AsyncLocalStorage;
}

export const hasNativeAsyncContext: boolean = (() => {
  const globals = globalThis as AsyncContextGlobals;
  return resolveNativeAsyncLocalStorage() !== undefined || globals.AsyncContext !== undefined;
})();

function createScopeStorage<T>(): ScopeStorage<T> {
  const globals = globalThis as AsyncContextGlobals;
  const NativeStorage = resolveNativeAsyncLocalStorage();
  if (NativeStorage !== undefined) return new NativeStorage<T>();
  if (globals.AsyncContext !== undefined) {
    const variable = new globals.AsyncContext.Variable<T>();
    return { getStore: () => variable.get(), run: (store, fn) => variable.run(store, fn) };
  }
  return createFallbackScopeStorage<T>();
}

export function snapshotAsyncContext(): <R>(fn: () => R) => R {
  const NativeStorage = resolveNativeAsyncLocalStorage();
  if (typeof NativeStorage?.snapshot === "function") {
    return NativeStorage.snapshot();
  }
  const current = storage.getStore();
  return (fn) => storage.run(current ?? { context: undefined }, fn);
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

export function withoutActiveContextScope<T>(fn: () => T, owner?: unknown): T {
  if (storage.suspend !== undefined) return storage.suspend(fn, owner);
  const current = storage.getStore();
  if (current === undefined) return fn();
  if (owner !== undefined && current.context !== owner) return fn();
  return storage.run({ context: undefined }, fn);
}

export function isActiveContext(ctx: AlsContext): boolean {
  return storage.getStore()?.context === ctx;
}

export function activeAlsContext(): AlsContext | undefined {
  return contextStorage.getStore();
}

export function readActiveContextKey<T>(key: ContextKey<T>): T | undefined {
  return contextStorage.getStore()?.get(key);
}

export function updateActiveVirtualContext<T>(
  key: ContextKey<T>,
  updater: (current: T | undefined) => T,
): void {
  const store = contextStorage.getStore();
  if (store !== undefined) {
    store.setVirtualContext(key, updater(store.get(key)));
  }
}

export function runWithIsolatedAsyncContext<T>(
  fn: () => Promise<T>,
  options?: IsolatedAsyncContextOptions,
): Promise<T> {
  if (hasNativeAsyncContext || storage.runExclusive === undefined) {
    if (options?.signal?.aborted) {
      return Promise.reject(abortReasonOf(options.signal));
    }
    return fn();
  }
  return storage.runExclusive(fn, options);
}

/**
 * The caller of the session code is running for, or `undefined` outside eve-run code. Unlike `loadContext`, it never throws,
 * so a library that serves several callers from one process can read who the current one is without being handed the context.
 */
export function getCurrentAuth(): SessionAuthContext | null | undefined {
  return contextStorage.getStore()?.get(AuthKey);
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
