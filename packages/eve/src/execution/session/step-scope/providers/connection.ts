import type { ContextContainer } from "#context/container.js";
import { ConnectionRegistryKey, SessionKey } from "#context/keys.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";

export { ConnectionRegistryKey } from "#context/keys.js";

export function createStepConnectionRegistry(
  ctx: ContextContainer,
  connections: readonly ResolvedConnectionDefinition[] | undefined,
): ConnectionRegistry | undefined {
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
  return new ConnectionRegistryImpl(connections, sharing);
}

export const connectionProvider: FrameworkContextProvider<ConnectionRegistry> = {
  key: ConnectionRegistryKey,

  create(ctx, _session) {
    const registry = createStepConnectionRegistry(ctx, ctx.get(SessionAgentKey)?.connections());
    return registry === undefined ? undefined : { value: registry };
  },

  dispose: (registry) => registry.dispose(),
};
