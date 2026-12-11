import {
  getChannelBuildMetadata,
  setChannelInstrumentationKind,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import {
  isHttpRouteDefinition,
  isWebSocketRouteDefinition,
  type RouteDefinition,
} from "#channel/routes.js";
import {
  type ChannelRouteMethod,
  isDisabledRouteSentinel,
} from "#definitions/authoring/channel.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import { normalizeChannelDefinition } from "#internal/authored-definition/channel.js";
import {
  expectObjectRecord,
  getAuthoredModuleExport,
  materializeAuthoredModuleExport,
} from "#internal/authored-module.js";
import type { ResolvedChannelDefinition, ResolvedModuleSourceRef } from "#runtime/types.js";
import type { ProgrammaticModuleNamespace } from "#shared/agent-source.js";
import type { ChannelRouteDescriptor } from "#shared/host-metadata.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";

function sourceRefOf(ref: {
  readonly exportName?: string;
  readonly logicalPath: string;
  readonly sourceId: string;
}): ResolvedModuleSourceRef {
  return {
    ...(ref.exportName !== undefined && { exportName: ref.exportName }),
    logicalPath: ref.logicalPath,
    sourceId: ref.sourceId,
    sourceKind: "module",
  };
}

function channelRouteFromNormalized(
  descriptor: ChannelRouteDescriptor,
  channelDef: ReturnType<typeof normalizeChannelDefinition>,
): ResolvedChannelDefinition {
  const matched = channelDef.routes.find(
    (r: RouteDefinition) =>
      r.method.toUpperCase() === descriptor.method.toUpperCase() && r.path === descriptor.urlPath,
  );
  const channelKind = `channel:${descriptor.name}`;
  setChannelInstrumentationKind(channelDef, channelKind);
  if (channelDef.adapter && channelDef.adapter.kind !== HTTP_ADAPTER_KIND) {
    (channelDef.adapter as { kind: string }).kind = channelKind;
  }
  const httpRoute =
    matched !== undefined && descriptor.method !== "WEBSOCKET" && isHttpRouteDefinition(matched)
      ? matched
      : undefined;
  const wsRoute =
    matched !== undefined &&
    descriptor.method === "WEBSOCKET" &&
    isWebSocketRouteDefinition(matched)
      ? matched
      : undefined;
  return {
    adapter: channelDef.adapter,
    ...(descriptor.adapterKind !== undefined && { adapterKind: descriptor.adapterKind }),
    cors: descriptor.cors,
    definition: channelDef,
    fetch: async (req: Request, ctx: any) =>
      httpRoute
        ? httpRoute.handler(req, ctx)
        : Response.json({ error: "No matching route handler.", ok: false }, { status: 404 }),
    handler: httpRoute?.handler,
    ...(descriptor.manifest !== undefined && { manifest: descriptor.manifest }),
    method: descriptor.method,
    name: descriptor.name,
    receive: channelDef.receive,
    turnPolicy: channelDef.turnPolicy,
    urlPath: descriptor.urlPath,
    ...(descriptor.vercelConnect !== undefined && { vercelConnect: descriptor.vercelConnect }),
    websocket: wsRoute?.handler,
    ...sourceRefOf(descriptor),
  };
}

export function resolveChannelValue(source: ModuleSourceRef, rawValue: unknown) {
  const channelName = stripLogicalPathExtension(source.logicalPath).replace(/^channels\//, "");
  if (isDisabledRouteSentinel(rawValue)) return { kind: "disabled" as const, name: channelName };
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
  const rawKind = (definition.adapter as { kind?: unknown } | undefined)?.kind;
  const adapterKind = typeof rawKind === "string" && rawKind.length > 0 ? rawKind : undefined;
  const vercelConnect = extractVercelConnectMetadata(buildMetadata?.externalCredentials);
  const descriptors: ChannelRouteDescriptor[] = definition.routes.map((route) => ({
    ...(adapterKind !== undefined && { adapterKind }),
    ...(definition.cors !== undefined && { cors: definition.cors }),
    ...sourceRefOf(source),
    kind: "channel" as const,
    ...(buildMetadata?.manifest !== undefined && { manifest: buildMetadata.manifest }),
    method: route.method.toUpperCase() as ChannelRouteMethod,
    name: channelName,
    urlPath: route.path,
    ...(vercelConnect !== undefined && { vercelConnect }),
  }));
  const resolved = new Map<string, ResolvedChannelDefinition>(
    descriptors.map((d) => [
      `${d.sourceId}\0${d.method}\0${d.urlPath}`,
      channelRouteFromNormalized(d, definition),
    ]),
  );
  return {
    descriptors,
    kind: "channel" as const,
    name: channelName,
    offersSubscriptions: definition.onEvent !== undefined,
    resolved,
  };
}

export async function resolveBundledRootChannels(input: {
  readonly effectiveRoutes: readonly ChannelRouteDescriptor[];
  readonly modules: Readonly<Record<string, ProgrammaticModuleNamespace>>;
  readonly resources?: readonly {
    readonly kind: string;
    readonly source: ModuleSourceRef;
  }[];
}): Promise<readonly ResolvedChannelDefinition[]> {
  const effectiveSourceIds = new Set(input.effectiveRoutes.map((route) => route.sourceId));
  const sourcesByKey = new Map<string, ModuleSourceRef>();
  for (const route of input.effectiveRoutes) {
    const refKey = `${route.sourceId}\0${route.exportName ?? ""}`;
    if (!sourcesByKey.has(refKey)) {
      sourcesByKey.set(refKey, sourceRefOf(route));
    }
  }
  if (input.resources !== undefined) {
    for (const entry of input.resources) {
      if (entry.kind !== "channel" || !effectiveSourceIds.has(entry.source.sourceId)) continue;
      const refKey = `${entry.source.sourceId}\0${entry.source.exportName ?? ""}`;
      if (!sourcesByKey.has(refKey)) {
        sourcesByKey.set(refKey, entry.source);
      }
    }
  }
  const resolvedByKey = new Map<string, ResolvedChannelDefinition>();
  for (const source of sourcesByKey.values()) {
    const ns = input.modules[source.sourceId];
    const missing = `Missing compiled module namespace for channel source "${source.sourceId}".`;
    const record = expectObjectRecord(ns, missing);
    const value = await materializeAuthoredModuleExport(getAuthoredModuleExport(record, source));
    const res = resolveChannelValue(source, value);
    if (res.kind !== "disabled") {
      for (const [key, channel] of res.resolved) {
        resolvedByKey.set(key, channel);
      }
    }
  }
  return input.effectiveRoutes.map((descriptor) => {
    const resolved = resolvedByKey.get(
      `${descriptor.sourceId}\0${descriptor.method}\0${descriptor.urlPath}`,
    );
    if (resolved === undefined) {
      throw new Error(
        `Missing resolved channel route ${descriptor.method} ${descriptor.urlPath} from "${descriptor.logicalPath}".`,
      );
    }
    return resolved;
  });
}
