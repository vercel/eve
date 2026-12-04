import type { CompiledConnectionDefinition, CompiledDefinition } from "#compiler/manifest.js";
import {
  dynamicDefinition,
  loadModuleBackedDefinition,
  type ModuleBackedDefinitionLoadOptions,
} from "#compiler/normalize-helpers.js";
import type { ConnectionSourceRef } from "#discover/manifest.js";
import {
  normalizeMcpClientConnectionDefinition,
  normalizeOpenApiConnectionDefinition,
  normalizeWebhookConnectionDefinition,
} from "#internal/authored-definition/connection.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { readStampedConnectionProtocol } from "#public/definitions/connections/protocol.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";

export type CompiledConnectionEntry =
  | { readonly kind: "connection"; readonly definition: CompiledConnectionDefinition }
  | { readonly kind: "dynamic"; readonly definition: CompiledDefinition };

export function compileConnectionValue(
  source: ConnectionSourceRef,
  loaded: unknown,
): CompiledConnectionEntry {
  const message = `Expected the connection export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`;
  const dynamic = dynamicDefinition("connection", source, loaded, source.connectionName);
  if (dynamic !== undefined) return { definition: dynamic, kind: "dynamic" };

  const reservation = eveNamespaceReservation(source.connectionName);
  if (reservation !== undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" uses the reserved name "${source.connectionName}". Rename its path; ${reservation}.`,
    );
  }
  const protocol = readStampedConnectionProtocol(loaded);
  if (protocol === undefined) {
    throw new Error(
      `Connection "${source.logicalPath}" exports a plain object. Wrap it in defineMcpClientConnection({...}), defineOpenAPIConnection({...}), or defineWebhookConnection({...}) from "eve/connections"; plain objects no longer default to MCP.`,
    );
  }

  const shared = {
    connectionName: source.connectionName,
    exportName: source.exportName,
    logicalPath: source.logicalPath,
    sourceId: source.sourceId,
    sourceKind: "module" as const,
  };
  let compiled: CompiledConnectionDefinition;
  let auth: unknown;
  if (protocol === "webhook") {
    const normalized = normalizeWebhookConnectionDefinition(loaded, message);
    compiled = {
      ...shared,
      description: normalized.description ?? "",
      protocol: "webhook",
      static_events: { methods: [...(normalized.events.methods ?? ["POST"])] },
      url: "",
    };
    auth = normalized.auth;
  } else if (protocol === "openapi") {
    const normalized = normalizeOpenApiConnectionDefinition(loaded, message);
    compiled = {
      ...shared,
      description: normalized.description,
      protocol: "openapi",
      url: normalized.baseUrl ?? "",
    };
    if (normalized.events !== undefined) {
      compiled.static_events = { methods: [...(normalized.events.methods ?? ["POST"])] };
    }
    auth = normalized.auth;
  } else {
    const normalized = normalizeMcpClientConnectionDefinition(loaded, message);
    compiled = {
      ...shared,
      description: normalized.description,
      protocol: "mcp",
      url: normalized.url,
    };
    if (normalized.experimental?.events !== undefined) {
      compiled.experimental_events = true;
    }
    if (normalized.events !== undefined) {
      compiled.static_events = { methods: [...(normalized.events.methods ?? ["POST"])] };
    }
    auth = normalized.auth;
  }

  const vercelConnect = extractVercelConnectMetadata(
    auth === null || typeof auth !== "object"
      ? undefined
      : (auth as { readonly vercelConnect?: unknown }).vercelConnect,
  );
  if (vercelConnect !== undefined) compiled.vercelConnect = vercelConnect;
  return { definition: compiled, kind: "connection" };
}

export async function compileConnectionDefinition(
  _agentRoot: string,
  source: ConnectionSourceRef,
  options: ModuleBackedDefinitionLoadOptions,
): Promise<CompiledConnectionEntry> {
  return compileConnectionValue(
    source,
    await loadModuleBackedDefinition({
      binding: options.binding,
      kind: "connection",
      loadNamespace: options.loadNamespace,
      source,
    }),
  );
}
