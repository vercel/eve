import { SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import type { ConnectionRegistry } from "#connections/runtime/registry-types.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { FrameworkContextProvider } from "#context/provider.js";

export { ConnectionRegistryKey } from "#context/providers/connection-key.js";

export const connectionProvider: FrameworkContextProvider<ConnectionRegistry> = {
  key: ConnectionRegistryKey,

  create(ctx, _session) {
    const connections = ctx.get(SessionAgentKey)?.connections();
    if (connections === undefined) return undefined;
    const session = ctx.get(SessionKey);
    const sharing =
      session === undefined
        ? undefined
        : {
            catalogCache: mcpToolCatalogCache,
            pool: mcpClientPool,
            scope: JSON.stringify([session.sessionId, session.auth]),
          };
    return { value: new ConnectionRegistryImpl(connections, sharing) };
  },

  dispose: (registry) => registry.dispose(),
};
