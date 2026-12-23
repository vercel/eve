import type { ContextContainer } from "#context/container.js";
import { ConnectionRegistryKey, LiveCacheScopeKey, SessionKey } from "#context/keys.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import {
  McpToolCatalogAgentScopeKey,
  mcpToolCatalogCache,
} from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { readDefinitionsState } from "#definitions/cached-slot.js";
import { getRuntimeCompiledArtifactsCacheKey } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { FrameworkContextProvider } from "#execution/session/step-scope/provider.js";

export { ConnectionRegistryKey } from "#context/keys.js";

function connectionPoolAgentScope(ctx: ContextContainer): unknown {
  const agent = ctx.get(SessionAgentKey);
  if (agent !== undefined) {
    const compiled = agent.compiled;
    if (compiled !== undefined) {
      const source = compiled.compiledArtifactsSource;
      const sourceKey = source === undefined ? null : getRuntimeCompiledArtifactsCacheKey(source);
      return ["bundle", sourceKey, compiled.turnAgent?.id ?? null, agent.nodeId ?? null];
    }
    const ref = agent.reference;
    const refKey =
      ref === undefined
        ? null
        : ref.kind === "bundle"
          ? [
              "bundle",
              ref.source === undefined ? null : getRuntimeCompiledArtifactsCacheKey(ref.source),
              ref.nodeId ?? null,
            ]
          : ["runtime", ref.id];
    return [agent.id ?? null, agent.nodeId ?? null, refKey];
  }
  const inlineScope = ctx.get(McpToolCatalogAgentScopeKey);
  return inlineScope === undefined ? null : ["inline", inlineScope.agentId, inlineScope.nodeId];
}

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
          scope: JSON.stringify([
            ctx.get(LiveCacheScopeKey) ?? null,
            connectionPoolAgentScope(ctx),
            readDefinitionsState(ctx).revision ?? null,
            session.sessionId,
            session.auth,
          ]),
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
