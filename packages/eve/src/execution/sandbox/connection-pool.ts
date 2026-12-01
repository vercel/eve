import {
  sandboxConnectionDisposal,
  sandboxConnectionReopener,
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

interface PooledSandboxEntry {
  reopen(): SandboxConnection<object>;
}

export class SandboxConnectionPool {
  readonly #pool: IdleResourcePool<PooledSandboxEntry>;
  readonly #providerIds = new WeakMap<SandboxProviderRuntime, number>();
  #nextProviderId = 0;

  constructor(options: { readonly idleMs?: number; readonly maxIdleConnections?: number } = {}) {
    this.#pool = new IdleResourcePool<PooledSandboxEntry>({
      close: async () => {},
      idleMs: options.idleMs ?? 60_000,
      maxIdle: options.maxIdleConnections ?? 64,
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
    const reopener = sandboxConnectionReopener(connection);
    if (
      reopener === undefined &&
      (sandboxConnectionDisposal(connection) !== undefined || connection.close !== undefined)
    ) {
      return undefined;
    }
    const entry: PooledSandboxEntry = {
      reopen: reopener ?? (() => connection),
    };
    if (!this.#pool.adopt(this.#key(input), entry)) return undefined;
    return this.#createLease(entry, connection);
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
    entry: PooledSandboxEntry,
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
