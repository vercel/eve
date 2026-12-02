import type { CompiledConnectionDefinition } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import { expectObjectRecord } from "#internal/authored-module.js";
import { normalizeApproval } from "#internal/authored-definition/approval.js";
import type { ConnectionToolCallDefinition } from "#public/definitions/connections/tool-call.js";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
  validateMcpConnectionUrl,
  validateOpenApiBaseUrl,
  validateOpenApiSpec,
} from "#internal/authored-definition/connection.js";
import { readStampedConnectionProtocol } from "#public/definitions/connections/protocol.js";
import {
  connectionDefinitionKey,
  registerDefinitionSource,
} from "#internal/authored-definition/source-identity.js";
import { toErrorMessage } from "#shared/errors.js";
import type {
  ConnectionAuthResolver,
  HeadersDefinition,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { loadResolvedModuleExport, ResolveAgentError } from "#runtime/resolve-helpers.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { createConnectionInstanceId } from "#runtime/connections/instance-identity.js";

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
    const resolvedRecord = expectObjectRecord(
      resolvedExportValue,
      `Expected the connection export "${definition.exportName ?? "default"}" from "${definition.logicalPath}" to return an object.`,
    );

    const validationMessage = `Connection "${definition.connectionName}" at "${definition.logicalPath}":`;
    const resolvedUrl = resolveRuntimeConnectionUrl(definition, resolvedRecord, validationMessage);
    const resolvedDescription =
      typeof resolvedRecord.description === "string" && resolvedRecord.description.length > 0
        ? resolvedRecord.description
        : definition.description;

    const hasAuth = resolvedRecord.auth !== undefined;
    const hasHeaders = resolvedRecord.headers !== undefined;
    const filter =
      definition.protocol === "openapi" ? resolvedRecord.operations : resolvedRecord.tools;

    const result: {
      experimental_events?: ResolvedConnectionDefinition["experimental_events"];
      approval?: ResolvedConnectionDefinition["approval"];
      authorization?: ResolvedConnectionDefinition["authorization"];
      connectionName: string;
      description: string;
      exportName: typeof definition.exportName;
      headers?: Readonly<HeadersDefinition>;
      instanceId: string;
      logicalPath: string;
      protocol: ResolvedConnectionDefinition["protocol"];
      protocolVersionDiscovery?: boolean;
      forwardPrincipal?: boolean;
      sourceId: string;
      sourceKind: "module";
      spec?: ResolvedConnectionDefinition["spec"];
      toolCall?: Readonly<ConnectionToolCallDefinition>;
      tools?: Readonly<ToolFilterDefinition>;
      url: string;
    } = {
      connectionName: definition.connectionName,
      description: resolvedDescription,
      exportName: definition.exportName,
      logicalPath: definition.logicalPath,
      instanceId: createConnectionInstanceId({
        connectionName: definition.connectionName,
        instanceKey:
          typeof resolvedRecord.instanceKey === "string" ? resolvedRecord.instanceKey : undefined,
        protocol: definition.protocol,
        sourceId: definition.sourceId,
        url: resolvedUrl,
      }),
      protocol: definition.protocol,
      sourceId: definition.sourceId,
      sourceKind: "module",
      url: resolvedUrl,
    };

    if (hasAuth) {
      if (typeof resolvedRecord.auth === "function") {
        result.authorization = resolvedRecord.auth as ConnectionAuthResolver;
      } else {
        try {
          result.authorization = normalizeAuthorizationSpec(resolvedRecord.auth, validationMessage);
        } catch (error) {
          throw new ResolveAgentError(toErrorMessage(error), {
            logicalPath: definition.logicalPath,
            sourceId: definition.sourceId,
          });
        }
      }
    }

    assertConnectConnectionUrl(definition, resolvedUrl, result.authorization);

    if (definition.protocol === "mcp" && resolvedRecord.protocolVersionDiscovery !== undefined) {
      if (typeof resolvedRecord.protocolVersionDiscovery !== "boolean") {
        throw new Error('"protocolVersionDiscovery" must be a boolean.');
      }
      result.protocolVersionDiscovery = resolvedRecord.protocolVersionDiscovery;
    }

    if (definition.protocol === "mcp" && resolvedRecord.forwardPrincipal !== undefined) {
      if (typeof resolvedRecord.forwardPrincipal !== "boolean") {
        throw new Error('"forwardPrincipal" must be a boolean.');
      }
      result.forwardPrincipal = resolvedRecord.forwardPrincipal;
    }

    if (definition.experimental_events === true) {
      const callbacks = normalizeMcpClientConnectionDefinition(
        resolvedRecord,
        `Connection "${definition.connectionName}":`,
      ).experimental?.events;
      const authorization =
        typeof result.authorization === "object" ? result.authorization : undefined;
      if (
        callbacks === undefined ||
        authorization?.vercelConnect?.experimental_events === undefined
      )
        throw new ResolveAgentError(
          `Connection "${definition.connectionName}": experimental.events requires a static Connect auth provider with the events bridge.`,
          { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
        );
      result.experimental_events = {
        callbacks,
        authorization,
        connector: authorization.vercelConnect.connector,
        backend: authorization.vercelConnect.experimental_events,
      };
    }

    if (hasHeaders) {
      result.headers = resolvedRecord.headers as Readonly<HeadersDefinition>;
    }

    if (resolvedRecord.toolCall !== undefined) {
      result.toolCall = resolvedRecord.toolCall as Readonly<ConnectionToolCallDefinition>;
    }

    if (filter !== undefined) {
      result.tools = filter as Readonly<ToolFilterDefinition>;
    }

    if (definition.protocol === "openapi" && resolvedRecord.spec !== undefined) {
      validateRuntimeConnectionField(definition, () =>
        validateOpenApiSpec(resolvedRecord, validationMessage),
      );
      result.spec = resolvedRecord.spec as ResolvedConnectionDefinition["spec"];
    }

    if (resolvedRecord.approval !== undefined) {
      result.approval = normalizeApproval(
        resolvedRecord.approval,
        '"approval" must be a policy function or { request, response?, prompt? }.',
      );
    }

    registerDefinitionSource(
      resolvedRecord,
      { kind: "connection", logicalPath: definition.logicalPath, name: definition.connectionName },
      connectionDefinitionKey(resolvedUrl, resolvedDescription),
    );

    return result;
  } catch (error) {
    if (error instanceof ResolveAgentError) {
      throw error;
    }
    throw new ResolveAgentError(
      `Failed to resolve connection "${definition.connectionName}" from "${definition.logicalPath}": ${toErrorMessage(error)}`,
      {
        logicalPath: definition.logicalPath,
        sourceId: definition.sourceId,
      },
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
  if (protocol === undefined) {
    throw new Error(message);
  }

  registerDefinitionSource(value as object, {
    kind: "connection",
    logicalPath: source.logicalPath,
    name: source.connectionName,
  });

  if (protocol === "openapi") {
    const normalized = normalizeOpenApiConnectionDefinition(value, message);
    assertAuthenticatedDynamicInstanceKey(normalized.auth, normalized.instanceKey, message);
    return omitUndefined({
      approval: normalized.approval,
      authorization: normalized.auth as ResolvedConnectionDefinition["authorization"],
      connectionName: source.connectionName,
      description: normalized.description,
      exportName: source.exportName,
      headers: normalized.headers,
      instanceId: createConnectionInstanceId({
        connectionName: source.connectionName,
        instanceKey: normalized.instanceKey,
        protocol,
        sourceId: source.sourceId,
        url: normalized.baseUrl ?? "",
      }),
      logicalPath: source.logicalPath,
      protocol,
      sourceId: source.sourceId,
      sourceKind: "module" as const,
      spec: normalized.spec,
      toolCall: normalized.toolCall,
      tools: normalized.operations,
      url: normalized.baseUrl ?? "",
    });
  }

  const normalized = normalizeMcpClientConnectionDefinition(value, message);
  if (normalized.experimental?.events !== undefined) {
    throw new Error(
      `${message} experimental_events requires a statically authored connection so eve can mount its receiver at build time.`,
    );
  }
  assertAuthenticatedDynamicInstanceKey(normalized.auth, normalized.instanceKey, message);
  return omitUndefined({
    approval: normalized.approval,
    authorization: normalized.auth as ResolvedConnectionDefinition["authorization"],
    connectionName: source.connectionName,
    description: normalized.description,
    exportName: source.exportName,
    headers: normalized.headers,
    instanceId: createConnectionInstanceId({
      connectionName: source.connectionName,
      instanceKey: normalized.instanceKey,
      protocol,
      sourceId: source.sourceId,
      url: normalized.url,
    }),
    logicalPath: source.logicalPath,
    protocol,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
    toolCall: normalized.toolCall,
    protocolVersionDiscovery: normalized.protocolVersionDiscovery,
    forwardPrincipal: normalized.forwardPrincipal,
    tools: normalized.tools,
    url: normalized.url,
  });
}

function resolveRuntimeConnectionUrl(
  definition: CompiledConnectionDefinition,
  resolvedRecord: Record<string, unknown>,
  message: string,
): string {
  if (definition.protocol === "openapi") {
    validateRuntimeConnectionField(definition, () =>
      validateOpenApiBaseUrl(resolvedRecord, message),
    );
    return typeof resolvedRecord.baseUrl === "string" ? resolvedRecord.baseUrl : "";
  }
  validateRuntimeConnectionField(definition, () =>
    validateMcpConnectionUrl(resolvedRecord, message),
  );
  return resolvedRecord.url as string;
}

function assertConnectConnectionUrl(
  definition: CompiledConnectionDefinition,
  resolvedUrl: string,
  authorization: ResolvedConnectionDefinition["authorization"],
): void {
  const isConnectBacked =
    definition.vercelConnect !== undefined ||
    (typeof authorization === "object" && authorization.vercelConnect !== undefined);
  if (!isConnectBacked) return;
  if (definition.protocol === "openapi" && resolvedUrl.length === 0) {
    throw new ResolveAgentError(
      `Connect-backed OpenAPI connection "${definition.connectionName}" must set baseUrl explicitly.`,
      { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
    );
  }
  if (definition.vercelConnect !== undefined && resolvedUrl !== definition.url) {
    throw new ResolveAgentError(
      `Connect-backed connection "${definition.connectionName}" must keep its compiled URL "${definition.url}" at runtime, got "${resolvedUrl}".`,
      { logicalPath: definition.logicalPath, sourceId: definition.sourceId },
    );
  }
}

function validateRuntimeConnectionField(
  definition: CompiledConnectionDefinition,
  validate: () => void,
): void {
  try {
    validate();
  } catch (error) {
    throw new ResolveAgentError(toErrorMessage(error), {
      logicalPath: definition.logicalPath,
      sourceId: definition.sourceId,
    });
  }
}

function assertAuthenticatedDynamicInstanceKey(
  authorization: unknown,
  instanceKey: string | undefined,
  message: string,
): void {
  if (authorization === undefined || instanceKey !== undefined) return;
  throw new Error(
    `${message} Authenticated dynamic connections must set "instanceKey" to a stable, non-secret account or tenant identifier.`,
  );
}

function omitUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}
