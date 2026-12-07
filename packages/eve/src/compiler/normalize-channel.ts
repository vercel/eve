import { getChannelBuildMetadata } from "#channel/compiled-channel.js";
import type { CompiledChannelDefinition } from "#compiler/manifest.js";
import {
  loadModuleBackedDefinition,
  type ModuleBackedDefinitionLoadOptions,
} from "#compiler/normalize-helpers.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import { normalizeChannelDefinition } from "#internal/authored-definition/channel.js";
import { type ChannelRouteMethod, isDisabledRouteSentinel } from "#public/definitions/channel.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";

export type CompiledChannelEntry =
  | { readonly kind: "disabled"; readonly name: string }
  | {
      readonly channelDefinition: ReturnType<typeof normalizeChannelDefinition>;
      readonly definitions: readonly CompiledChannelDefinition[];
      readonly kind: "channel";
      readonly name: string;
      readonly offersSubscriptions: boolean;
    };

export function compileChannelValue(
  source: ModuleSourceRef,
  rawValue: unknown,
): CompiledChannelEntry {
  const channelName = stripLogicalPathExtension(source.logicalPath).replace(/^channels\//, "");
  if (isDisabledRouteSentinel(rawValue)) return { kind: "disabled", name: channelName };

  const definition = normalizeChannelDefinition(
    rawValue,
    `Expected the channel export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`,
  );
  const buildMetadata = getChannelBuildMetadata(definition, channelName);
  for (const route of definition.routes) {
    if (readWorkflowFunctionId(route.handler) !== undefined) {
      throw new Error(
        `${source.logicalPath} (${route.method} ${route.path}): ${workflowCallbackErrorMessage("channel")}`,
      );
    }
  }
  const adapter = definition.adapter as { kind?: unknown } | undefined;
  const adapterKind =
    adapter !== null &&
    typeof adapter === "object" &&
    typeof adapter.kind === "string" &&
    adapter.kind.length > 0
      ? adapter.kind
      : undefined;

  return {
    channelDefinition: definition,
    definitions: definition.routes.map((route) => ({
      adapterKind,
      cors: definition.cors,
      exportName: source.exportName,
      kind: "channel" as const,
      logicalPath: source.logicalPath,
      manifest: buildMetadata?.manifest,
      method: route.method.toUpperCase() as ChannelRouteMethod,
      name: channelName,
      sourceId: source.sourceId,
      sourceKind: "module" as const,
      urlPath: route.path,
      vercelConnect: extractVercelConnectMetadata(buildMetadata?.externalCredentials),
    })),
    kind: "channel",
    name: channelName,
    offersSubscriptions: definition.onEvent !== undefined,
  };
}

export async function compileChannelDefinition(
  _agentRoot: string,
  source: ModuleSourceRef,
  options: ModuleBackedDefinitionLoadOptions,
): Promise<CompiledChannelEntry> {
  return compileChannelValue(
    source,
    await loadModuleBackedDefinition({
      binding: options.binding,
      kind: "channel",
      loadNamespace: options.loadNamespace,
      source,
    }),
  );
}
