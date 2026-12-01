import { McpConnectionClient } from "#runtime/connections/mcp-client.js";
import type { McpToolCatalogCache } from "#runtime/connections/mcp-tool-catalog-cache.js";
import { IdleResourcePool } from "#runtime/idle-resource-pool.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";

export class McpClientPool {
  readonly #pool: IdleResourcePool<McpConnectionClient>;
  readonly #ids = new WeakMap<ResolvedConnectionDefinition, number>();
  #nextId = 0;

  constructor(options: { readonly idleMs?: number; readonly maxIdleClients?: number } = {}) {
    this.#pool = new IdleResourcePool<McpConnectionClient>({
      close: (client) => client.close(),
      idleMs: options.idleMs ?? 60_000,
      isReusable: (client) => client.reusable,
      maxIdle: options.maxIdleClients ?? 128,
    });
  }

  get size(): number {
    return this.#pool.size;
  }

  acquire(
    scope: string,
    connection: ResolvedConnectionDefinition,
    options?: { readonly catalogCache?: McpToolCatalogCache },
  ): McpConnectionClient {
    return this.#pool.getOrCreate(
      `${this.#connectionId(connection)}:${scope}`,
      () => new McpConnectionClient(connection, { catalogCache: options?.catalogCache }),
    );
  }

  async release(
    client: McpConnectionClient,
    options: { readonly discard?: boolean } = {},
  ): Promise<void> {
    await this.#pool.release(client, options);
  }

  async closeIdle(): Promise<void> {
    await this.#pool.closeIdle();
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

export const mcpClientPool = new McpClientPool();
