import type { Approval } from "#approval/definition.js";
import { assertNotConnectionOwned } from "#shared/connection-ownership.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import { McpConnectionClient } from "#connections/runtime/mcp-client.js";
import type { McpClientPool } from "#connections/runtime/mcp-client-pool.js";
import type { McpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { OpenApiConnectionClient } from "#connections/runtime/openapi-client.js";
import type { ConnectionClient, HeadersDefinition } from "#shared/connection-types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import { sha256Base64Url } from "#shared/sha256.js";

export interface ConnectionClientSharing {
  readonly catalogCache?: McpToolCatalogCache;
  readonly pool: McpClientPool;
  readonly scope: string;
}

export class ConnectionRegistryImpl implements ConnectionRegistry {
  #clients = new Map<string, ConnectionClient>();
  #connections: readonly ResolvedConnectionDefinition[];
  #dynamicPoolKeys = new Map<string, string>();
  readonly #staticConnections: readonly ResolvedConnectionDefinition[];
  readonly #sharing: ConnectionClientSharing | undefined;
  readonly #pooled = new Set<McpConnectionClient>();
  #disposed = false;

  constructor(
    connections: readonly ResolvedConnectionDefinition[],
    sharing?: ConnectionClientSharing,
  ) {
    this.#staticConnections = connections;
    this.#connections = connections;
    this.#sharing = sharing;
  }

  async replaceDynamicConnections(
    connectionsByResolver: ReadonlyMap<string, readonly ResolvedConnectionDefinition[]>,
    dynamicVersions?: ReadonlyMap<string, string>,
  ): Promise<void> {
    const { connections: next, dynamicPoolKeys: nextDynamicPoolKeys } =
      this.#buildEffectiveConnections(connectionsByResolver, dynamicVersions);
    const previousByName = new Map(
      this.#connections.map((connection) => [connection.connectionName, connection]),
    );
    const nextByName = new Map(next.map((connection) => [connection.connectionName, connection]));
    const staleClients: ConnectionClient[] = [];

    for (const [name, client] of this.#clients) {
      const nextConnection = nextByName.get(name);
      const previousKey = this.#dynamicPoolKeys.get(name);
      const nextKey = nextDynamicPoolKeys.get(name);
      if (previousByName.get(name) === nextConnection && previousKey === nextKey) continue;
      if (
        previousKey !== undefined &&
        previousKey === nextKey &&
        nextConnection !== undefined &&
        client instanceof McpConnectionClient &&
        client.canRefreshConnection
      ) {
        client.setConnection(nextConnection);
        continue;
      }
      this.#clients.delete(name);
      staleClients.push(client);
    }

    this.#connections = next;
    this.#dynamicPoolKeys = nextDynamicPoolKeys;
    await Promise.allSettled(staleClients.map((client) => this.#returnClient(client, true)));
  }

  #buildEffectiveConnections(
    effectiveResolvers: ReadonlyMap<string, readonly ResolvedConnectionDefinition[]>,
    dynamicVersions?: ReadonlyMap<string, string>,
  ): {
    readonly connections: readonly ResolvedConnectionDefinition[];
    readonly dynamicPoolKeys: Map<string, string>;
  } {
    const dynamicNames = new Map<string, string>();
    const dynamicPoolKeys = new Map<string, string>();
    const connections = new Map(
      this.#staticConnections.map((connection) => [connection.connectionName, connection]),
    );
    for (const [resolverSlug, definitions] of effectiveResolvers) {
      for (const definition of definitions) {
        const previousOwner = dynamicNames.get(definition.connectionName);
        if (previousOwner !== undefined && previousOwner !== resolverSlug) {
          throw new Error(
            `Dynamic connection "${definition.connectionName}" from resolver "${resolverSlug}" collides with dynamic resolver "${previousOwner}". Namespace the map key manually.`,
          );
        }
        dynamicNames.set(definition.connectionName, resolverSlug);
        connections.set(definition.connectionName, definition);
        const poolKey = dynamicPoolKeyFor(
          resolverSlug,
          definition,
          dynamicVersions?.get(definition.connectionName),
        );
        if (poolKey !== undefined) dynamicPoolKeys.set(definition.connectionName, poolKey);
      }
    }
    for (const name of dynamicNames.keys()) assertNoNestedConnection(name, connections.keys());
    return { connections: [...connections.values()], dynamicPoolKeys };
  }

  getClient(connectionName: string): ConnectionClient {
    const existing = this.#clients.get(connectionName);
    if (existing !== undefined) {
      return existing;
    }

    const connection = this.#connections.find((c) => c.connectionName === connectionName);
    if (connection === undefined) {
      throw new Error(`Connection "${connectionName}" is not registered.`);
    }

    const client: ConnectionClient =
      connection.protocol === "openapi"
        ? new OpenApiConnectionClient(connection)
        : this.#mcpClient(connection);
    this.#clients.set(connectionName, client);
    return client;
  }

  getConnectionApproval(connectionName: string): Approval | undefined {
    const connection = this.#connections.find((c) => c.connectionName === connectionName);
    return connection?.approval;
  }

  getConnectionNames(): readonly string[] {
    return this.#connections.map((c) => c.connectionName);
  }

  getStaticConnectionNames(): readonly string[] {
    return this.#staticConnections.map((c) => c.connectionName);
  }

  getConnections(): readonly ResolvedConnectionDefinition[] {
    return this.#connections;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    const clients = [...this.#clients.values()];
    this.#clients.clear();
    await Promise.allSettled(clients.map((client) => this.#returnClient(client, false)));
  }

  #mcpClient(connection: ResolvedConnectionDefinition): McpConnectionClient {
    const sharing = this.#sharing;
    if (sharing === undefined || this.#disposed) {
      return new McpConnectionClient(connection);
    }
    if (this.#staticConnections.includes(connection)) {
      const client = sharing.pool.acquire(sharing.scope, connection, {
        catalogCache: sharing.catalogCache,
      });
      this.#pooled.add(client);
      return client;
    }
    const dynamicKey = this.#dynamicPoolKeys.get(connection.connectionName);
    if (dynamicKey === undefined) {
      return new McpConnectionClient(connection, { catalogCache: sharing.catalogCache });
    }
    const client = sharing.pool.acquire(sharing.scope, connection, {
      catalogCache: sharing.catalogCache,
      key: dynamicKey,
    });
    this.#pooled.add(client);
    return client;
  }

  async #returnClient(client: ConnectionClient, discard: boolean): Promise<void> {
    if (client instanceof McpConnectionClient && this.#pooled.delete(client)) {
      await this.#sharing?.pool.release(client, { discard });
    } else {
      await client.close();
    }
  }
}

function dynamicPoolKeyFor(
  resolverSlug: string,
  connection: ResolvedConnectionDefinition,
  version: string | undefined,
): string | undefined {
  if (connection.protocol !== "mcp" || connection.experimental_events !== undefined) {
    return undefined;
  }
  const authorization = connection.authorization;
  const authSummary =
    authorization === undefined
      ? null
      : typeof authorization === "function"
        ? "resolver"
        : {
            connector: authorization.vercelConnect?.connector ?? null,
            principalType: authorization.principalType,
          };
  const providedArgs = Object.keys(connection.toolCall?.providedArguments ?? {}).sort();
  return sha256Base64Url(
    JSON.stringify([
      resolverSlug,
      connection.connectionName,
      connection.url,
      connection.instanceId ?? null,
      version ?? null,
      authSummary,
      staticHeadersSummary(connection.headers),
      connection.forwardPrincipal === true,
      connection.protocolVersionDiscovery ?? null,
      connection.skills === true,
      providedArgs,
    ]),
  ).slice(0, 22);
}

function staticHeadersSummary(headers: Readonly<HeadersDefinition> | undefined): {
  readonly dynamic: "fn" | readonly string[];
  readonly static: readonly (readonly [string, string])[];
} | null {
  if (headers === undefined) return null;
  if (typeof headers === "function") return { dynamic: "fn", static: [] };
  const staticEntries: [string, string][] = [];
  const dynamicNames: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (typeof value === "string") staticEntries.push([lower, value]);
    else dynamicNames.push(lower);
  }
  staticEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  dynamicNames.sort();
  return { dynamic: dynamicNames, static: staticEntries };
}

function assertNoNestedConnection(dynamicName: string, connectionNames: Iterable<string>): void {
  for (const other of connectionNames) {
    if (other === dynamicName) continue;
    const [name, owner] =
      other.length < dynamicName.length ? [dynamicName, other] : [other, dynamicName];
    assertNotConnectionOwned({
      connectionNames: [owner],
      name,
      remedy: `Rename the dynamic connection "${dynamicName}".`,
      subject: "Connection",
    });
  }
}
