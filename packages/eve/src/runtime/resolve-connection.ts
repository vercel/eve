import type { CompiledConnectionDefinition } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { normalizeApproval } from "#internal/authored-definition/approval.js";
import {
  normalizeConnectionWebhooks,
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
} from "#internal/authored-definition/connection.js";
import {
  connectionDefinitionKey,
  registerDefinitionSource,
} from "#internal/authored-definition/source-identity.js";
import { expectObjectRecord } from "#internal/authored-module.js";
import { sameEnvironmentVercelOidc } from "#public/channels/same-environment-oidc.js";
import { readStampedConnectionProtocol } from "#public/definitions/connections/protocol.js";
import type { ConnectionToolCallDefinition } from "#public/definitions/connections/tool-call.js";
import { createConnectionInstanceId } from "#runtime/connections/instance-identity.js";
import { loadResolvedModuleExport, ResolveAgentError } from "#runtime/resolve-helpers.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type {
  ConnectionAuthResolver,
  HeadersDefinition,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import { toErrorMessage } from "#shared/errors.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";

export function hydrateResolvedConnection(
  definition: CompiledConnectionDefinition,
  record: Record<string, unknown>,
): ResolvedConnectionDefinition {
  registerDefinitionSource(
    record,
    { kind: "connection", logicalPath: definition.logicalPath, name: definition.connectionName },
    connectionDefinitionKey(definition.url, definition.description),
  );

  let authorization: ResolvedConnectionDefinition["authorization"];
  if (record.auth !== undefined) {
    if (typeof record.auth === "function") {
      authorization = record.auth as ConnectionAuthResolver;
    } else {
      try {
        authorization = normalizeAuthorizationSpec(
          record.auth,
          `Connection "${definition.connectionName}" at "${definition.logicalPath}":`,
        );
      } catch (error) {
        throw new ResolveAgentError(toErrorMessage(error), {
          logicalPath: definition.logicalPath,
          sourceId: definition.sourceId,
        });
      }
    }
  }

  let protocolVersionDiscovery: boolean | undefined;
  let forwardPrincipal: boolean | undefined;
  if (definition.protocol === "mcp") {
    if (record.protocolVersionDiscovery !== undefined) {
      if (typeof record.protocolVersionDiscovery !== "boolean") {
        throw new Error('"protocolVersionDiscovery" must be a boolean.');
      }
      protocolVersionDiscovery = record.protocolVersionDiscovery;
    }
    if (record.forwardPrincipal !== undefined) {
      if (typeof record.forwardPrincipal !== "boolean") {
        throw new Error('"forwardPrincipal" must be a boolean.');
      }
      forwardPrincipal = record.forwardPrincipal;
    }
  }

  let experimentalEvents: ResolvedConnectionDefinition["experimental_events"];
  if (definition.experimental_events === true) {
    const callbacks = normalizeMcpClientConnectionDefinition(
      record,
      `Connection "${definition.connectionName}":`,
    ).experimental?.events;
    const staticAuth = typeof authorization === "object" ? authorization : undefined;
    if (callbacks === undefined || staticAuth?.vercelConnect?.experimental_events === undefined) {
      throw new ResolveAgentError(
        `Connection "${definition.connectionName}": experimental.events requires a static Connect auth provider with the events bridge.`,
        { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
      );
    }
    experimentalEvents = {
      authorization: staticAuth,
      backend: staticAuth.vercelConnect.experimental_events,
      callbacks,
      connector: staticAuth.vercelConnect.connector,
    };
  }

  let experimentalWebhooks: ResolvedConnectionDefinition["experimental_webhooks"];
  if (definition.experimental_webhooks !== undefined) {
    const experimental =
      typeof record.experimental === "object" && record.experimental !== null
        ? (record.experimental as { readonly webhooks?: unknown })
        : undefined;
    if (experimental?.webhooks === undefined) {
      throw new ResolveAgentError(
        `Connection "${definition.connectionName}": missing experimental.webhooks definition at runtime.`,
        { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
      );
    }
    const webhooks = normalizeConnectionWebhooks(
      experimental.webhooks,
      `Connection "${definition.connectionName}":`,
      authorization,
    );
    let verify: NonNullable<ResolvedConnectionDefinition["experimental_webhooks"]>["verify"];
    if (webhooks.trigger === "connect") {
      const verifyOidc = sameEnvironmentVercelOidc();
      const parse = webhooks.parse;
      verify = async (request, ctx) => {
        const caller = await verifyOidc(request);
        if (caller === null) return { ok: false, status: 401 };
        return await parse(request, ctx);
      };
    } else {
      verify = webhooks.verify;
    }
    experimentalWebhooks = {
      handle: webhooks.handle,
      methods: webhooks.methods ?? definition.experimental_webhooks.methods,
      subscriptions: webhooks.subscriptions,
      verify,
    };
  }

  const filter = definition.protocol === "openapi" ? record.operations : record.tools;
  return omitUndefined({
    approval:
      record.approval === undefined
        ? undefined
        : normalizeApproval(
            record.approval,
            '"approval" must be a policy function or { request, response?, prompt? }.',
          ),
    authorization,
    connectionName: definition.connectionName,
    description: definition.description,
    experimental_events: experimentalEvents,
    experimental_webhooks: experimentalWebhooks,
    exportName: definition.exportName,
    forwardPrincipal,
    headers: record.headers as Readonly<HeadersDefinition> | undefined,
    instanceId: createConnectionInstanceId({
      connectionName: definition.connectionName,
      instanceKey: typeof record.instanceKey === "string" ? record.instanceKey : undefined,
      protocol: definition.protocol,
      sourceId: definition.sourceId,
      url: definition.url,
    }),
    logicalPath: definition.logicalPath,
    protocol: definition.protocol,
    protocolVersionDiscovery,
    sourceId: definition.sourceId,
    sourceKind: "module" as const,
    spec:
      definition.protocol === "openapi"
        ? (record.spec as ResolvedConnectionDefinition["spec"])
        : undefined,
    toolCall: record.toolCall as Readonly<ConnectionToolCallDefinition> | undefined,
    tools: filter as Readonly<ToolFilterDefinition> | undefined,
    url: definition.url,
  });
}

export async function resolveConnectionDefinition(
  definition: CompiledConnectionDefinition,
  moduleMap: CompiledModuleMap,
  nodeId: string | undefined,
): Promise<ResolvedConnectionDefinition> {
  try {
    const resolvedExportValue = await loadResolvedModuleExport({
      definition,
      kindLabel: "connection",
      moduleMap,
      nodeId,
    });
    const record = expectObjectRecord(
      resolvedExportValue,
      `Expected the connection export "${definition.exportName ?? "default"}" from "${definition.logicalPath}" to return an object.`,
    );
    return hydrateResolvedConnection(definition, record);
  } catch (error) {
    if (error instanceof ResolveAgentError) throw error;
    throw new ResolveAgentError(
      `Failed to resolve connection "${definition.connectionName}" from "${definition.logicalPath}": ${toErrorMessage(error)}`,
      { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
    );
  }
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

  registerDefinitionSource(value as object, {
    kind: "connection",
    logicalPath: source.logicalPath,
    name: source.connectionName,
  });

  if (protocol === "openapi") {
    const n = normalizeOpenApiConnectionDefinition(value, message);
    if (n.experimental?.webhooks !== undefined) {
      throw new Error(
        `${message} experimental.webhooks requires a statically authored connection so eve can mount its receiver at build time.`,
      );
    }
    assertAuthenticatedDynamicInstanceKey(n.auth, n.instanceKey, message);
    return omitUndefined({
      approval: n.approval,
      authorization: n.auth as ResolvedConnectionDefinition["authorization"],
      connectionName: source.connectionName,
      description: n.description,
      exportName: source.exportName,
      headers: n.headers,
      instanceId: createConnectionInstanceId({
        connectionName: source.connectionName,
        instanceKey: n.instanceKey,
        protocol,
        sourceId: source.sourceId,
        url: n.baseUrl ?? "",
      }),
      logicalPath: source.logicalPath,
      protocol,
      sourceId: source.sourceId,
      sourceKind: "module" as const,
      spec: n.spec,
      toolCall: n.toolCall,
      tools: n.operations,
      url: n.baseUrl ?? "",
    });
  }

  const n = normalizeMcpClientConnectionDefinition(value, message);
  if (n.experimental?.events !== undefined) {
    throw new Error(
      `${message} experimental_events requires a statically authored connection so eve can mount its receiver at build time.`,
    );
  }
  if (n.experimental?.webhooks !== undefined) {
    throw new Error(
      `${message} experimental.webhooks requires a statically authored connection so eve can mount its receiver at build time.`,
    );
  }
  assertAuthenticatedDynamicInstanceKey(n.auth, n.instanceKey, message);
  return omitUndefined({
    approval: n.approval,
    authorization: n.auth as ResolvedConnectionDefinition["authorization"],
    connectionName: source.connectionName,
    description: n.description,
    exportName: source.exportName,
    forwardPrincipal: n.forwardPrincipal,
    headers: n.headers,
    instanceId: createConnectionInstanceId({
      connectionName: source.connectionName,
      instanceKey: n.instanceKey,
      protocol,
      sourceId: source.sourceId,
      url: n.url,
    }),
    logicalPath: source.logicalPath,
    protocol,
    protocolVersionDiscovery: n.protocolVersionDiscovery,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
    toolCall: n.toolCall,
    tools: n.tools,
    url: n.url,
  });
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

function assertAuthenticatedDynamicInstanceKey(
  auth: unknown,
  instanceKey: string | undefined,
  message: string,
): void {
  if (auth !== undefined && instanceKey === undefined) {
    throw new Error(
      `${message} Authenticated dynamic connections must set "instanceKey" so eve can isolate their cached schemas and auth state across principals.`,
    );
  }
}
