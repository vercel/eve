import {
  sandboxConnectionPooling,
  type SandboxConnectionPooling,
} from "#execution/sandbox/connection-disposal.js";
import { IdleResourcePool } from "#runtime/idle-resource-pool.js";
import type { SandboxConnection, SandboxProviderRuntime } from "#sandbox/provider.js";
import type { SandboxSessionState } from "#sandbox/state.js";

export interface SandboxConnectionPoolKey {
  readonly authScope: string;
  readonly ownerNodeId: string;
  readonly persisted: SandboxSessionState;
  readonly provider: SandboxProviderRuntime;
  readonly sessionId: string;
}

export interface SandboxConnectionPoolScope {
  readonly authScope: string;
  readonly pool: SandboxConnectionPool;
}

export interface PooledSandboxLease {
  readonly connection: SandboxConnection<object>;
  release(options?: { readonly discard?: boolean }): Promise<void>;
}

export class SandboxConnectionPool {
  readonly #pool: IdleResourcePool<SandboxConnectionPooling>;
  readonly #providerIds = new WeakMap<SandboxProviderRuntime, number>();
  #nextProviderId = 0;

  constructor(
    options: {
      readonly idleMs?: number;
      readonly maxIdleConnections?: number;
      readonly now?: () => number;
    } = {},
  ) {
    this.#pool = new IdleResourcePool<SandboxConnectionPooling>({
      close: async () => {},
      idleMs: options.idleMs ?? 60_000,
      isReusable: (entry) => entry.isReusable?.() !== false,
      maxIdle: options.maxIdleConnections ?? 64,
      now: options.now,
    });
  }

  get size(): number {
    return this.#pool.size;
  }

  leaseExisting(input: SandboxConnectionPoolKey): PooledSandboxLease | undefined {
    const entry = this.#pool.leaseExisting(this.#key(input));
    if (entry === undefined) return undefined;
    return this.#createLease(entry, entry.reopen());
  }

  adopt(
    input: SandboxConnectionPoolKey,
    connection: SandboxConnection<object>,
  ): PooledSandboxLease | undefined {
    const pooling = sandboxConnectionPooling(connection);
    if (pooling === undefined || pooling.isReusable?.() === false) {
      return undefined;
    }
    if (!this.#pool.adopt(this.#key(input), pooling)) return undefined;
    return this.#createLease(pooling, connection);
  }

  async discardSession(input: {
    readonly ownerNodeId: string;
    readonly provider: SandboxProviderRuntime;
    readonly sessionId: string;
  }): Promise<void> {
    const providerId = this.#providerIds.get(input.provider);
    if (providerId === undefined) return;
    await this.#pool.discardPrefix(`${providerId}\0${input.ownerNodeId}\0${input.sessionId}\0`);
  }

  async closeIdle(): Promise<void> {
    await this.#pool.closeIdle();
  }

  #createLease(
    entry: SandboxConnectionPooling,
    connection: SandboxConnection<object>,
  ): PooledSandboxLease {
    let released = false;
    return {
      connection,
      release: async (options) => {
        if (released) return;
        released = true;
        await this.#pool.release(entry, options);
      },
    };
  }

  #key(input: SandboxConnectionPoolKey): string {
    return [
      this.#providerId(input.provider),
      input.ownerNodeId,
      input.sessionId,
      input.authScope,
      input.persisted.providerName,
      String(input.persisted.stateProtocolVersion),
      input.persisted.generation,
      JSON.stringify(input.persisted.state),
    ].join("\0");
  }

  #providerId(provider: SandboxProviderRuntime): number {
    let id = this.#providerIds.get(provider);
    if (id === undefined) {
      id = this.#nextProviderId++;
      this.#providerIds.set(provider, id);
    }
    return id;
  }
}

export const sandboxConnectionPool = new SandboxConnectionPool();
