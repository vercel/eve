import { AsyncLocalStorage } from "node:async_hooks";

export interface IdleResourcePoolOptions<T extends object> {
  readonly close: (resource: T) => Promise<void>;
  readonly idleMs?: number;
  readonly isReusable?: (resource: T) => boolean;
  readonly maxIdle?: number;
  readonly now?: () => number;
}

export class IdleResourcePool<T extends object> {
  readonly #entries = new Map<string, PoolEntry<T>>();
  readonly #leased = new Map<T, PoolEntry<T>>();
  readonly #close: (resource: T) => Promise<void>;
  readonly #isReusable: ((resource: T) => boolean) | undefined;
  readonly #idleMs: number;
  readonly #maxIdle: number;
  readonly #now: () => number;

  constructor(options: IdleResourcePoolOptions<T>) {
    this.#close = options.close;
    this.#isReusable = options.isReusable;
    this.#idleMs = options.idleMs ?? 60_000;
    this.#maxIdle = options.maxIdle ?? 128;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  getOrCreate(key: string, create: () => T): T {
    let entry = this.#liveEntry(key);
    if (entry === undefined) {
      entry = {
        key,
        resource: create(),
        state: { leases: 1, status: "leased" },
      };
      this.#entries.set(key, entry);
    } else {
      entry.state = transitionPoolEntry(entry.state, { type: "acquire" });
    }
    this.#leased.set(entry.resource, entry);
    return entry.resource;
  }

  leaseExisting(key: string): T | undefined {
    const entry = this.#liveEntry(key);
    if (entry === undefined) return undefined;
    entry.state = transitionPoolEntry(entry.state, { type: "acquire" });
    this.#leased.set(entry.resource, entry);
    return entry.resource;
  }

  adopt(key: string, resource: T): boolean {
    if (this.#liveEntry(key) !== undefined || this.#leased.has(resource)) return false;
    const entry: PoolEntry<T> = {
      key,
      resource,
      state: { leases: 1, status: "leased" },
    };
    this.#entries.set(key, entry);
    this.#leased.set(resource, entry);
    return true;
  }

  async release(resource: T, options: { readonly discard?: boolean } = {}): Promise<void> {
    const entry = this.#leased.get(resource);
    if (entry === undefined) return;
    const discard = options.discard === true || this.#isReusable?.(resource) === false;
    const next = transitionPoolEntry(entry.state, {
      discard,
      scheduleIdle: () => {
        const idleTimer = setTimeout(() => void this.#evict(entry), this.#idleMs);
        idleTimer.unref?.();
        return {
          expiresAt: this.#now() + this.#idleMs,
          idleTimer,
          releaseContext: AsyncLocalStorage.snapshot(),
        };
      },
      type: "release",
    });
    entry.state = next;

    if (next.status === "retiring" || next.status === "closed") {
      if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    }
    if (next.status === "leased" || next.status === "retiring") return;

    this.#leased.delete(resource);
    if (next.status === "closed") {
      await this.#closeQuietly(resource);
      return;
    }

    this.#entries.delete(entry.key);
    this.#entries.set(entry.key, entry);
    const idle = [...this.#entries.values()].filter(
      (candidate) => candidate.state.status === "idle",
    );
    for (const excess of idle.slice(0, Math.max(0, idle.length - this.#maxIdle))) {
      void this.#evict(excess);
    }
  }

  async discardKey(key: string): Promise<void> {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    await this.#discardEntry(entry);
  }

  async discardPrefix(prefix: string): Promise<void> {
    const matches = [...this.#entries.values()].filter((entry) => entry.key.startsWith(prefix));
    await Promise.all(matches.map((entry) => this.#discardEntry(entry)));
  }

  async closeIdle(): Promise<void> {
    const idle = [...this.#entries.values()].filter((entry) => entry.state.status === "idle");
    await Promise.all(idle.map((entry) => this.#evict(entry)));
  }

  #liveEntry(key: string): PoolEntry<T> | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    const reusable = this.#isReusable?.(entry.resource) !== false;
    if (entry.state.status === "idle" && (entry.state.expiresAt <= this.#now() || !reusable)) {
      void this.#evict(entry);
      return undefined;
    }
    if (!reusable) {
      void this.#discardEntry(entry);
      return undefined;
    }
    return entry;
  }

  async #discardEntry(entry: PoolEntry<T>): Promise<void> {
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    if (entry.state.status === "idle") {
      const { releaseContext } = entry.state;
      entry.state = transitionPoolEntry(entry.state, { type: "evict" });
      await releaseContext(() => this.#closeQuietly(entry.resource));
    } else if (entry.state.status === "leased") {
      entry.state = { leases: entry.state.leases, status: "retiring" };
    }
  }

  async #evict(entry: PoolEntry<T>): Promise<void> {
    if (entry.state.status !== "idle" || this.#entries.get(entry.key) !== entry) return;
    const { releaseContext } = entry.state;
    entry.state = transitionPoolEntry(entry.state, { type: "evict" });
    this.#entries.delete(entry.key);
    await releaseContext(() => this.#closeQuietly(entry.resource));
  }

  async #closeQuietly(resource: T): Promise<void> {
    await this.#close(resource).catch(() => undefined);
  }
}

type ReleaseContext = <R>(fn: () => R) => R;

type PoolEntryState =
  | { readonly status: "leased"; readonly leases: number }
  | { readonly status: "retiring"; readonly leases: number }
  | {
      readonly expiresAt: number;
      readonly status: "idle";
      readonly idleTimer: ReturnType<typeof setTimeout>;
      readonly releaseContext: ReleaseContext;
    }
  | { readonly status: "closed" };

type PoolEntryTransition =
  | { readonly type: "acquire" }
  | {
      readonly type: "release";
      readonly discard: boolean;
      readonly scheduleIdle: () => {
        readonly expiresAt: number;
        readonly idleTimer: ReturnType<typeof setTimeout>;
        readonly releaseContext: ReleaseContext;
      };
    }
  | { readonly type: "evict" };

function transitionPoolEntry(state: PoolEntryState, event: PoolEntryTransition): PoolEntryState {
  switch (event.type) {
    case "acquire":
      switch (state.status) {
        case "leased":
          return { leases: state.leases + 1, status: "leased" };
        case "idle":
          clearTimeout(state.idleTimer);
          return { leases: 1, status: "leased" };
        case "retiring":
        case "closed":
          throw new Error(`Cannot acquire pool entry in "${state.status}" state.`);
      }
    case "release":
      switch (state.status) {
        case "leased": {
          const remaining = state.leases - 1;
          if (event.discard) {
            return remaining > 0 ? { leases: remaining, status: "retiring" } : { status: "closed" };
          }
          if (remaining > 0) {
            return { leases: remaining, status: "leased" };
          }
          return { status: "idle", ...event.scheduleIdle() };
        }
        case "retiring": {
          const remaining = state.leases - 1;
          return remaining > 0 ? { leases: remaining, status: "retiring" } : { status: "closed" };
        }
        case "idle":
        case "closed":
          throw new Error(`Cannot release pool entry in "${state.status}" state.`);
      }
    case "evict":
      switch (state.status) {
        case "idle":
          clearTimeout(state.idleTimer);
          return { status: "closed" };
        case "leased":
        case "retiring":
        case "closed":
          throw new Error(`Cannot evict pool entry in "${state.status}" state.`);
      }
  }
}

interface PoolEntry<T> {
  readonly key: string;
  readonly resource: T;
  state: PoolEntryState;
}
