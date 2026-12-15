import { assertNotConnectionOwned } from "#shared/connection-ownership.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { CONNECTION_SLUG_PATTERN } from "#discover/grammar.js";
import { readStampedConnectionProtocol } from "#definitions/authoring/connections/protocol.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { resolveDynamicConnectionValue } from "#runtime/resolve-resources.js";
import { compiledBundleOf } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedConnectionDefinition, ResolvedDynamicDefinition } from "#runtime/types.js";
import type { JsonObject } from "#shared/json.js";
import {
  authoredEvaluate,
  dynamicConnectionVersions,
  dynamicSlotLayer,
  sessionConnectionNames,
  slotsOf,
} from "#definitions/cached-slot.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { namedEntries, type EntryKind } from "#definitions/named.js";
import { dynamicToolNames } from "./tools.js";

export { dynamicConnectionVersions, sessionConnectionNames };

export const connectionsLayer: HarnessLayer = {
  id: "eve.connections",
  install: installDynamicConnections,
  label: "the agent's connections",
  resolveTools: async (run, below) => {
    const tools = await below();
    await installDynamicConnections(run.container);
    return {
      ...tools,
      connections: run.container.get(ConnectionRegistryKey)?.getConnections() ?? [],
    };
  },
};

export function connectionLayer(resolver: ResolvedDynamicDefinition<"connection">): HarnessLayer {
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicSlotLayer(
    {
      id: `connection:${resolver.extensionNamespace ?? ""}:${resolver.slug}`,
      label: resolver.logicalPath,
      ...(resolver.lifetime !== undefined && { lifetime: resolver.lifetime }),
    },
    (evaluation) => evaluate(evaluation),
    {
      finalize: (raw, ctx) => {
        const resolved = namedEntries(resolver, raw, CONNECTIONS).map(({ entry: value, name }) =>
          resolveDynamicConnectionValue(value, {
            connectionName: name,
            exportName: resolver.exportName,
            logicalPath: resolver.logicalPath,
            sourceId: resolver.sourceId,
            sourceKind: "module",
          }),
        );
        assertOwnsNoEntries(ctx, resolved, resolver);
        if (resolved.length === 0) return null;
        return { live: resolved, value: resolved.map(target) };
      },
      tools: (lower) => lower,
    },
  );
}

function target(connection: ResolvedConnectionDefinition): JsonObject {
  const authorization = connection.authorization;
  const principalType =
    typeof authorization === "object" && authorization !== null
      ? authorization.principalType
      : undefined;
  return {
    name: connection.connectionName,
    protocol: connection.protocol,
    url: connection.url,
    ...(connection.instanceId !== undefined && { instanceId: connection.instanceId }),
    ...(principalType !== undefined && { principalType }),
  };
}

export async function installDynamicConnections(ctx: Pick<ContextReader, "get">): Promise<void> {
  const registry = ctx.get(ConnectionRegistryKey);
  if (!(registry instanceof ConnectionRegistryImpl)) return;
  await registry.replaceDynamicConnections(
    new Map(
      slotsOf(ctx, "connection").map(({ id, live }) => [
        id,
        (live as readonly ResolvedConnectionDefinition[] | undefined) ?? [],
      ]),
    ),
  );
}

const CONNECTIONS: EntryKind = {
  is: (value) => readStampedConnectionProtocol(value) !== undefined,
  made: "defineMcpClientConnection() or defineOpenAPIConnection()",
  noun: "connection",
  pattern: CONNECTION_SLUG_PATTERN,
  rule: "Expected lowercase ASCII letters, digits, and dashes only, starting with a letter, up to 64 characters.",
};

function assertOwnsNoEntries(
  ctx: ContextContainer,
  connections: readonly ResolvedConnectionDefinition[],
  resolver: ResolvedDynamicDefinition<"connection">,
): void {
  const bundle = compiledBundleOf(ctx);
  const entryNames = [
    ...(bundle?.toolRegistry.toolsByName.keys() ?? []),
    ...(bundle?.subagentRegistry.subagentsByName.keys() ?? []),
    ...(bundle?.subagentRegistry.dynamicResolvers.map((dynamic) => dynamic.name) ?? []),
    ...dynamicToolNames(ctx),
  ];
  const connectionNames = connections.map((connection) => connection.connectionName);
  for (const name of entryNames) {
    assertNotConnectionOwned({
      connectionNames,
      name,
      remedy: `Rename it, or the dynamic connection that "${resolver.logicalPath}" returned.`,
      subject: "Tool or subagent",
    });
  }
}
