import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import type { McpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { snapshotAsyncContext } from "#context/container.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";

export class McpClientPool {
  readonly #entries = new Map<string, PoolEntry>();
  readonly #leased = new Map<McpConnectionClient, PoolEntry>();
  readonly #idleMs: number;
  readonly #maxIdleClients: number;
  readonly #now: () => number;
  readonly #ids = new WeakMap<ResolvedConnectionDefinition, number>();
  #nextId = 0;

  constructor(
    options: {
      readonly idleMs?: number;
      readonly maxIdleClients?: number;
      readonly now?: () => number;
    } = {},
  ) {
    this.#idleMs = options.idleMs ?? 60_000;
    this.#maxIdleClients = options.maxIdleClients ?? 128;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  acquire(
    scope: string,
    connection: ResolvedConnectionDefinition,
    options?: { readonly catalogCache?: McpToolCatalogCache; readonly key?: string },
  ): McpConnectionClient {
    const identity =
      options?.key !== undefined ? `k:${options.key}` : `r:${this.#connectionId(connection)}`;
    const key = `${identity}:${scope}`;
    let entry = this.#entries.get(key);
    if (entry !== undefined) {
      const reusable = entry.client.reusable;
      const sameConnection = entry.client.hasConnection(connection);
      const canReuseDynamic =
        options?.key === undefined || sameConnection || entry.client.canRefreshConnection;
      if (
        entry.state.status === "idle" &&
        (entry.state.expiresAt <= this.#now() || !reusable || !canReuseDynamic)
      ) {
        void this.#evict(entry);
        entry = undefined;
      } else if (
        !reusable ||
        !canReuseDynamic ||
        (options?.key !== undefined && entry.state.status === "leased" && !sameConnection)
      ) {
        this.#retireLeased(entry);
        entry = undefined;
      }
    }
    if (entry === undefined) {
      entry = {
        client: new McpConnectionClient(connection, { catalogCache: options?.catalogCache }),
        key,
        state: { status: "leased", leases: 1 },
      };
      this.#entries.set(key, entry);
    } else {
      if (options?.key !== undefined && entry.state.status === "idle") {
        entry.client.setConnection(connection);
      }
      entry.state = transitionPoolEntry(entry.state, { type: "acquire" });
    }
    this.#leased.set(entry.client, entry);
    return entry.client;
  }

  async release(client: McpConnectionClient, options: { readonly discard?: boolean } = {}) {
    const entry = this.#leased.get(client);
    if (entry === undefined) return;
    const discard = options.discard === true || !client.reusable;
    const next = transitionPoolEntry(entry.state, {
      type: "release",
      discard,
      scheduleIdle: () => {
        const idleTimer = setTimeout(() => void this.#evict(entry), this.#idleMs);
        idleTimer.unref?.();
        return {
          expiresAt: this.#now() + this.#idleMs,
          idleTimer,
          releaseContext: snapshotAsyncContext(),
        };
      },
    });
    entry.state = next;

    if (next.status === "retiring" || next.status === "closed") {
      if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    }
    if (next.status === "leased" || next.status === "retiring") return;

    this.#leased.delete(client);
    if (next.status === "closed") {
      await closeQuietly(client);
      return;
    }

    this.#entries.delete(entry.key);
    this.#entries.set(entry.key, entry);
    const idle = [...this.#entries.values()].filter(
      (candidate) => candidate.state.status === "idle",
    );
    for (const excess of idle.slice(0, Math.max(0, idle.length - this.#maxIdleClients))) {
      void this.#evict(excess);
    }
  }

  async closeIdle(): Promise<void> {
    const idle = [...this.#entries.values()].filter((entry) => entry.state.status === "idle");
    await Promise.all(idle.map((entry) => this.#evict(entry)));
  }

  #retireLeased(entry: PoolEntry): void {
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    if (entry.state.status === "leased") {
      entry.state = transitionPoolEntry(entry.state, { type: "retire" });
    }
  }

  async #evict(entry: PoolEntry): Promise<void> {
    if (entry.state.status !== "idle" || this.#entries.get(entry.key) !== entry) return;
    const { releaseContext } = entry.state;
    entry.state = transitionPoolEntry(entry.state, { type: "evict" });
    this.#entries.delete(entry.key);
    await releaseContext(() => closeQuietly(entry.client));
  }

  #connectionId(connection: ResolvedConnectionDefinition): number {
    let id = this.#ids.get(connection);
    if (id === undefined) {
      id = this.#nextId++;
      this.#ids.set(connection, id);
    }
    return id;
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
  | { readonly type: "retire" }
  | { readonly type: "evict" };

function transitionPoolEntry(state: PoolEntryState, event: PoolEntryTransition): PoolEntryState {
  switch (event.type) {
    case "acquire":
      switch (state.status) {
        case "leased":
          return { status: "leased", leases: state.leases + 1 };
        case "idle":
          clearTimeout(state.idleTimer);
          return { status: "leased", leases: 1 };
        case "retiring":
        case "closed":
          throw new Error(`Cannot acquire MCP pool entry in "${state.status}" state.`);
      }
    case "release":
      switch (state.status) {
        case "leased": {
          const remaining = state.leases - 1;
          if (event.discard) {
            return remaining > 0 ? { status: "retiring", leases: remaining } : { status: "closed" };
          }
          if (remaining > 0) {
            return { status: "leased", leases: remaining };
          }
          return { status: "idle", ...event.scheduleIdle() };
        }
        case "retiring": {
          const remaining = state.leases - 1;
          return remaining > 0 ? { status: "retiring", leases: remaining } : { status: "closed" };
        }
        case "idle":
        case "closed":
          throw new Error(`Cannot release MCP pool entry in "${state.status}" state.`);
      }
    case "retire":
      switch (state.status) {
        case "leased":
          return { status: "retiring", leases: state.leases };
        case "idle":
        case "retiring":
        case "closed":
          throw new Error(`Cannot retire MCP pool entry in "${state.status}" state.`);
      }
    case "evict":
      switch (state.status) {
        case "idle":
          clearTimeout(state.idleTimer);
          return { status: "closed" };
        case "leased":
        case "retiring":
        case "closed":
          throw new Error(`Cannot evict MCP pool entry in "${state.status}" state.`);
      }
  }
}

interface PoolEntry {
  readonly client: McpConnectionClient;
  readonly key: string;
  state: PoolEntryState;
}

async function closeQuietly(client: McpConnectionClient): Promise<void> {
  await client.close().catch(() => undefined);
}

export const mcpClientPool = new McpClientPool();
