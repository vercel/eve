import {
  sandboxConnectionPooling,
  type SandboxConnectionPooling,
} from "#execution/sandbox/connection-disposal.js";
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

interface PoolEntry {
  readonly expiresAt: number;
  readonly pooling: SandboxConnectionPooling;
}

export class SandboxConnectionPool {
  readonly #entries = new Map<string, PoolEntry>();
  readonly #idleMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #providerIds = new WeakMap<SandboxProviderRuntime, number>();
  #nextProviderId = 0;

  constructor(
    options: {
      readonly idleMs?: number;
      readonly maxIdleConnections?: number;
      readonly now?: () => number;
    } = {},
  ) {
    this.#idleMs = options.idleMs ?? 60_000;
    this.#maxEntries = options.maxIdleConnections ?? 64;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  reopen(input: SandboxConnectionPoolKey): SandboxConnection<object> | undefined {
    const key = this.#key(input);
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.#now() || entry.pooling.isReusable?.() === false) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#store(key, entry.pooling);
    return entry.pooling.reopen();
  }

  remember(input: SandboxConnectionPoolKey, connection: SandboxConnection<object>): void {
    const pooling = sandboxConnectionPooling(connection);
    if (pooling === undefined || pooling.isReusable?.() === false) return;
    this.#store(this.#key(input), pooling);
  }

  touch(input: SandboxConnectionPoolKey): void {
    const key = this.#key(input);
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    if (entry.pooling.isReusable?.() === false) {
      this.#entries.delete(key);
      return;
    }
    this.#store(key, entry.pooling);
  }

  discardSession(input: {
    readonly ownerNodeId: string;
    readonly provider: SandboxProviderRuntime;
    readonly sessionId: string;
  }): void {
    const providerId = this.#providerIds.get(input.provider);
    if (providerId === undefined) return;
    const prefix = `${providerId}\0${input.ownerNodeId}\0${input.sessionId}\0`;
    for (const key of this.#entries.keys()) {
      if (key.startsWith(prefix)) this.#entries.delete(key);
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  #store(key: string, pooling: SandboxConnectionPooling): void {
    this.#entries.delete(key);
    this.#entries.set(key, { expiresAt: this.#now() + this.#idleMs, pooling });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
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
