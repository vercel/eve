import { assertNotConnectionOwned } from "#shared/connection-ownership.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { CONNECTION_SLUG_PATTERN } from "#discover/grammar.js";
import { readStampedConnectionProtocol } from "#definitions/authoring/connections/protocol.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { resolveDynamicConnectionValue } from "#compiler/stack/connection-definition.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { ResolvedConnectionDefinition, ResolvedDynamicDefinition } from "#compiler/types.js";
import { parseJsonValue, type JsonObject } from "#shared/json.js";
import {
  authoredEvaluate,
  dynamicConnectionVersions,
  dynamicLayer,
  sessionConnectionNames,
  slotsOf,
} from "#definitions/cached-slot.js";
import { canonicalJson, digestCanonicalList } from "#definitions/memo-version.js";
import { createConnectionLazySource } from "#execution/catalog/step-catalog.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { namedEntries, type EntryKind } from "#definitions/named.js";
import { dynamicToolNames } from "./tools.js";

export { dynamicConnectionVersions, sessionConnectionNames };

const MAX_CACHED_KEYS_PER_DEFINITION = 16;

interface CachedResolvedConnection {
  readonly canonicalTarget: string;
  readonly resolved: ResolvedConnectionDefinition;
  readonly slotDigest: string;
  readonly slotValue: readonly JsonObject[];
  readonly targetValue: JsonObject;
}

const resolvedConnectionCache = new WeakMap<object, Map<string, CachedResolvedConnection>>();

function cachedDynamicConnection(
  value: unknown,
  source: Readonly<{
    readonly connectionName: string;
    readonly exportName?: string;
    readonly logicalPath: string;
    readonly sourceId: string;
    readonly sourceKind: "module";
  }>,
): CachedResolvedConnection {
  const build = (): CachedResolvedConnection => {
    const resolved = resolveDynamicConnectionValue(value, source);
    const targetValue = parseJsonValue(target(resolved)) as JsonObject;
    const canonicalTarget = canonicalJson(targetValue);
    const slotValue = [targetValue] as const;
    return {
      canonicalTarget,
      resolved,
      slotDigest: digestCanonicalList([canonicalTarget]),
      slotValue,
      targetValue,
    };
  };
  if (typeof value !== "object" || value === null) return build();
  const key = `${source.sourceId}\0${source.exportName ?? ""}\0${source.logicalPath}\0${source.connectionName}`;
  let byKey = resolvedConnectionCache.get(value);
  const hit = byKey?.get(key);
  if (hit !== undefined) return hit;
  const cached = build();
  if (byKey === undefined) resolvedConnectionCache.set(value, (byKey = new Map()));
  if (byKey.size >= MAX_CACHED_KEYS_PER_DEFINITION) {
    byKey.delete(byKey.keys().next().value!);
  }
  byKey.set(key, cached);
  return cached;
}

function metadataConnectionsOf(
  ctx: Pick<ContextReader, "get">,
): readonly ResolvedConnectionDefinition[] {
  const registry = ctx.get(ConnectionRegistryKey);
  const staticNames = new Set(
    registry instanceof ConnectionRegistryImpl
      ? registry.getStaticConnectionNames()
      : (registry?.getConnectionNames() ?? []),
  );
  const byName = new Map<string, ResolvedConnectionDefinition>();
  for (const connection of registry?.getConnections() ?? []) {
    if (staticNames.has(connection.connectionName)) {
      byName.set(connection.connectionName, connection);
    }
  }
  for (const { live, slot } of slotsOf(ctx, "connection")) {
    const liveList = live as readonly ResolvedConnectionDefinition[] | undefined;
    if (liveList !== undefined) {
      for (const connection of liveList) byName.set(connection.connectionName, connection);
      continue;
    }
    const targets = Array.isArray(slot.value) ? slot.value : [];
    for (const entry of targets) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as {
        readonly description?: unknown;
        readonly name?: unknown;
        readonly protocol?: unknown;
        readonly url?: unknown;
      };
      if (typeof record.name !== "string") continue;
      byName.set(record.name, {
        connectionName: record.name,
        description: typeof record.description === "string" ? record.description : "",
        logicalPath: "",
        protocol: record.protocol === "openapi" ? "openapi" : "mcp",
        sourceId: "",
        sourceKind: "module",
        url: typeof record.url === "string" ? record.url : "",
      });
    }
  }
  return [...byName.values()];
}

export const connectionsLayer: HarnessLayer = {
  id: "eve.connections",
  install: installDynamicConnections,
  label: "the agent's connections",
  resolveTools: async (run, below) => {
    const tools = await below();
    if (run.where.metadataOnly === true) {
      const connections = metadataConnectionsOf(run.container);
      return {
        ...tools,
        connections,
        ...(connections.length > 0 && {
          lazySource: createConnectionLazySource(
            connections,
            run.container.get(ConnectionRegistryKey),
            run.container,
            tools.agentApproval,
          ),
        }),
      };
    }
    await installDynamicConnections(run.container);
    const registry = run.container.get(ConnectionRegistryKey);
    const connections = registry?.getConnections() ?? [];
    return {
      ...tools,
      connections,
      ...(connections.length > 0 && {
        lazySource: createConnectionLazySource(
          connections,
          registry,
          run.container,
          tools.agentApproval,
        ),
      }),
    };
  },
};

export interface ConnectionNodeInfo {
  readonly staticEntryNames: readonly string[];
}

export function connectionLayer(
  resolver: ResolvedDynamicDefinition<"connection">,
  node?: ConnectionNodeInfo,
): HarnessLayer {
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicLayer(
    {
      id: `connection:${resolver.extensionNamespace ?? ""}:${resolver.slug}`,
      label: resolver.logicalPath,
    },
    (evaluation) => evaluate(evaluation),
    {
      finalize: (raw, ctx) => {
        const entries = namedEntries(resolver, raw, CONNECTIONS).map(({ entry: value, name }) =>
          cachedDynamicConnection(value, {
            connectionName: name,
            exportName: resolver.exportName,
            logicalPath: resolver.logicalPath,
            sourceId: resolver.sourceId,
            sourceKind: "module",
          }),
        );
        const resolved = entries.map((entry) => entry.resolved);
        assertOwnsNoEntries(ctx, resolved, resolver, node);
        if (entries.length === 0) return null;
        if (entries.length === 1) {
          const only = entries[0]!;
          return { digest: only.slotDigest, live: resolved, value: only.slotValue };
        }
        return {
          digest: digestCanonicalList(entries.map(({ canonicalTarget }) => canonicalTarget)),
          live: resolved,
          value: entries.map((entry) => entry.targetValue),
        };
      },
      tools: (lower) => lower,
    },
  );
}

export const connectionLayerFor = connectionLayer;

function target(connection: ResolvedConnectionDefinition): JsonObject {
  const authorization = connection.authorization;
  const principalType =
    typeof authorization === "object" && authorization !== null
      ? authorization.principalType
      : undefined;
  return {
    ...(connection.description !== "" && { description: connection.description }),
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
    dynamicConnectionVersions(ctx),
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
  node?: ConnectionNodeInfo,
): void {
  const staticNames =
    node !== undefined
      ? node.staticEntryNames
      : (() => {
          const agent = ctx.get(SessionAgentKey);
          const remote = agent?.roster({}).remote;
          return [
            ...Object.keys(agent?.config?.tools ?? {}),
            ...(remote?.subagentsByName.keys() ?? []),
            ...(remote?.dynamicResolvers.map((dynamic) => dynamic.name) ?? []),
          ];
        })();
  const entryNames = [...staticNames, ...dynamicToolNames(ctx)];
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
