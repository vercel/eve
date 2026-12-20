import type { ConnectionSourceRef } from "#discover/manifest.js";
import {
  assertDynamicSentinelKeys,
  dynamicEvaluate,
  isDynamicSentinel,
} from "#dynamic/definition.js";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
} from "#internal/authored-definition/connection.js";
import {
  connectionDefinitionKey,
  registerDefinitionSource,
} from "#internal/authored-definition/source-identity.js";
import { expectObjectRecord } from "#internal/authored-module.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { readStampedConnectionProtocol } from "#definitions/authoring/connections/protocol.js";
import type { ConnectionToolCallDefinition } from "#definitions/authoring/connections/tool-call.js";
import { createConnectionInstanceId } from "#connections/runtime/instance-identity.js";
import type { ResolvedConnectionDefinition, ResolvedDynamicDefinition } from "#compiler/types.js";
import type { AgentSourceOwner } from "#shared/agent-source.js";
import type {
  ConnectionAuthResolver,
  HeadersDefinition,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";

function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function buildConnectionFromProtocol(
  protocol: "mcp" | "openapi",
  value: unknown,
  source: Pick<ConnectionSourceRef, "connectionName" | "exportName" | "logicalPath" | "sourceId">,
  options: { readonly dynamic: boolean; readonly message: string },
): ResolvedConnectionDefinition {
  const { dynamic, message } = options;
  const record = dynamic ? undefined : expectObjectRecord(value, message);
  const rawAuth = record?.auth;
  const staticAuthorization: ResolvedConnectionDefinition["authorization"] =
    rawAuth === undefined
      ? undefined
      : typeof rawAuth === "function"
        ? (rawAuth as ConnectionAuthResolver)
        : normalizeAuthorizationSpec(
            rawAuth,
            `Connection "${source.connectionName}" at "${source.logicalPath}":`,
          );
  const vercelConnect = dynamic
    ? undefined
    : extractVercelConnectMetadata(
        rawAuth !== null && typeof rawAuth === "object"
          ? (rawAuth as { readonly vercelConnect?: unknown }).vercelConnect
          : undefined,
      );
  const isOpenApi = protocol === "openapi";
  const openApi = isOpenApi ? normalizeOpenApiConnectionDefinition(value, message) : undefined;
  const mcp = isOpenApi ? undefined : normalizeMcpClientConnectionDefinition(value, message);
  const n = openApi ?? mcp!;
  const url = openApi ? (openApi.baseUrl ?? "") : mcp!.url;

  registerDefinitionSource(
    value as object,
    { kind: "connection", logicalPath: source.logicalPath, name: source.connectionName },
    dynamic ? undefined : connectionDefinitionKey(url, n.description),
  );
  if (dynamic && n.auth !== undefined && n.instanceKey === undefined) {
    throw new Error(
      `${message} Authenticated dynamic connections must set "instanceKey" so eve can isolate their cached schemas and auth state across principals.`,
    );
  }
  if (dynamic && mcp?.experimental?.events !== undefined) {
    throw new Error(
      `${message} experimental_events requires a statically authored connection so eve can mount its receiver at build time.`,
    );
  }
  const authorization = dynamic
    ? (n.auth as ResolvedConnectionDefinition["authorization"])
    : staticAuthorization;
  let experimentalEvents: ResolvedConnectionDefinition["experimental_events"];
  if (!dynamic && mcp?.experimental?.events !== undefined) {
    const staticAuth = typeof authorization === "object" ? authorization : undefined;
    if (staticAuth?.vercelConnect?.experimental_events === undefined) {
      throw new Error(
        `Connection "${source.connectionName}": experimental.events requires a static Connect auth provider with the events bridge.`,
      );
    }
    experimentalEvents = {
      authorization: staticAuth,
      backend: staticAuth.vercelConnect.experimental_events,
      callbacks: mcp.experimental.events,
      connector: staticAuth.vercelConnect.connector,
    };
  }
  return omitUndefined({
    approval: n.approval,
    authorization,
    connectionName: source.connectionName,
    description: n.description,
    experimental_events: experimentalEvents,
    exportName: source.exportName,
    forwardPrincipal: mcp?.forwardPrincipal,
    headers: (dynamic ? n.headers : record!.headers) as Readonly<HeadersDefinition> | undefined,
    instanceId: createConnectionInstanceId({
      connectionName: source.connectionName,
      instanceKey: n.instanceKey,
      protocol,
      sourceId: source.sourceId,
      url,
    }),
    listingTimeoutMs: mcp?.listingTimeoutMs,
    logicalPath: source.logicalPath,
    protocol,
    protocolVersionDiscovery: mcp?.protocolVersionDiscovery,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
    spec: isOpenApi
      ? ((dynamic ? openApi!.spec : record!.spec) as ResolvedConnectionDefinition["spec"])
      : undefined,
    toolCall: (dynamic ? n.toolCall : record!.toolCall) as
      | Readonly<ConnectionToolCallDefinition>
      | undefined,
    tools: (dynamic
      ? isOpenApi
        ? openApi!.operations
        : mcp!.tools
      : isOpenApi
        ? record!.operations
        : record!.tools) as Readonly<ToolFilterDefinition> | undefined,
    url,
    vercelConnect,
  });
}

export function resolveConnectionValue(
  source: Pick<
    ConnectionSourceRef,
    "connectionName" | "exportName" | "logicalPath" | "sourceId" | "sourceKind"
  >,
  loaded: unknown,
  owner: AgentSourceOwner,
):
  | { readonly definition: ResolvedConnectionDefinition; readonly kind: "connection" }
  | { readonly definition: ResolvedDynamicDefinition<"connection">; readonly kind: "dynamic" } {
  const message = `Expected the connection export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`;
  if (isDynamicSentinel(loaded)) {
    assertDynamicSentinelKeys(loaded, source.logicalPath);
    return {
      definition: {
        evaluate: dynamicEvaluate(loaded),
        ...(owner.kind === "extension" && { extensionNamespace: owner.namespace }),
        kind: "connection",
        logicalPath: source.logicalPath,
        slug: source.connectionName,
        sourceId: source.sourceId,
        sourceKind: "module",
      },
      kind: "dynamic",
    };
  }
  const reservation = eveNamespaceReservation(source.connectionName);
  if (reservation !== undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" uses the reserved name "${source.connectionName}". Rename its path; ${reservation}.`,
    );
  }
  const protocol = readStampedConnectionProtocol(loaded);
  if (protocol === undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" exports a plain object. Wrap it in defineMcpClientConnection({...}) or defineOpenAPIConnection({...}) from "eve/connections"; plain objects no longer default to MCP.`,
    );
  }
  return {
    definition: buildConnectionFromProtocol(protocol, loaded, source, { dynamic: false, message }),
    kind: "connection",
  };
}

export function resolveDynamicConnectionValue(
  value: unknown,
  source: Readonly<ModuleSourceRef & { readonly connectionName: string }>,
): ResolvedConnectionDefinition {
  const protocol = readStampedConnectionProtocol(value);
  const message =
    `Dynamic connection "${source.connectionName}" from "${source.logicalPath}" must be created by ` +
    "defineMcpClientConnection() or defineOpenAPIConnection().";
  if (protocol === undefined) throw new Error(message);
  return buildConnectionFromProtocol(protocol, value, source, { dynamic: true, message });
}
