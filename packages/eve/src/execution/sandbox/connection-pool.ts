import { sandboxConnectionDisposal } from "#execution/sandbox/connection-disposal.js";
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

export class SandboxConnectionPool {
  readonly #pool: IdleResourcePool<SandboxConnection<object>>;
  readonly #providerIds = new WeakMap<SandboxProviderRuntime, number>();
  #nextProviderId = 0;

  constructor(options: { readonly idleMs?: number; readonly maxIdleConnections?: number } = {}) {
    this.#pool = new IdleResourcePool<SandboxConnection<object>>({
      close: closeSandboxConnection,
      idleMs: options.idleMs ?? 60_000,
      maxIdle: options.maxIdleConnections ?? 64,
    });
  }

  get size(): number {
    return this.#pool.size;
  }

  leaseExisting(input: SandboxConnectionPoolKey): SandboxConnection<object> | undefined {
    return this.#pool.leaseExisting(this.#key(input));
  }

  adopt(input: SandboxConnectionPoolKey, connection: SandboxConnection<object>): boolean {
    return this.#pool.adopt(this.#key(input), connection);
  }

  async release(
    connection: SandboxConnection<object>,
    options: { readonly discard?: boolean } = {},
  ): Promise<void> {
    await this.#pool.release(connection, options);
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

async function closeSandboxConnection(connection: SandboxConnection<object>): Promise<void> {
  try {
    await sandboxConnectionDisposal(connection)?.();
  } finally {
    await connection.close?.();
  }
}

export const sandboxConnectionPool = new SandboxConnectionPool();
