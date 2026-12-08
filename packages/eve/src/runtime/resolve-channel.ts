import { setChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import type { CompiledChannelDefinition } from "#compiler/manifest.js";
import type { CompiledModuleMap } from "#compiler/module-map.js";
import {
  isHttpRouteDefinition,
  isWebSocketRouteDefinition,
  type RouteDefinition,
} from "#channel/routes.js";
import { normalizeChannelDefinition } from "#internal/authored-definition/channel.js";
import { toErrorMessage } from "#shared/errors.js";
import {
  createResolvedModuleSourceRef,
  loadResolvedModuleExport,
  ResolveAgentError,
} from "#runtime/resolve-helpers.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";

export function hydrateResolvedChannel(
  definition: CompiledChannelDefinition,
  channelDefinition: ReturnType<typeof normalizeChannelDefinition>,
): ResolvedChannelDefinition {
  const sourceRef = createResolvedModuleSourceRef({
    exportName: definition.exportName,
    logicalPath: definition.logicalPath,
    sourceId: definition.sourceId,
  });

  const matchedRoute = channelDefinition.routes.find(
    (route) =>
      route.method.toUpperCase() === definition.method.toUpperCase() &&
      route.path === definition.urlPath,
  );

  const channelKind = `channel:${definition.name}`;
  setChannelInstrumentationKind(channelDefinition, channelKind);

  const adapter = channelDefinition.adapter;
  if (adapter && adapter.kind !== HTTP_ADAPTER_KIND) {
    (adapter as { kind: string }).kind = channelKind;
  }

  const httpRoute = resolveHttpRoute(definition, matchedRoute);
  const websocketRoute = resolveWebSocketRoute(definition, matchedRoute);

  return {
    name: definition.name,
    method: definition.method,
    urlPath: definition.urlPath,
    cors: definition.cors,
    fetch: async (req: Request, ctx: any) => {
      if (httpRoute) return httpRoute.handler(req, ctx);
      return Response.json({ error: "No matching route handler.", ok: false }, { status: 404 });
    },
    handler: httpRoute?.handler,
    websocket: websocketRoute?.handler,
    receive: channelDefinition.receive,
    definition: channelDefinition,
    adapter,
    turnPolicy: channelDefinition.turnPolicy,
    ...sourceRef,
  };
}

export async function resolveChannelDefinition(
  definition: CompiledChannelDefinition,
  moduleMap: CompiledModuleMap,
  nodeId: string | undefined,
): Promise<ResolvedChannelDefinition> {
  try {
    const resolvedExportValue = await loadResolvedModuleExport({
      definition,
      kindLabel: "channel",
      moduleMap,
      nodeId,
    });
    const channelDefinition = normalizeChannelDefinition(
      resolvedExportValue,
      `Expected the channel export "${definition.exportName ?? "default"}" from "${definition.logicalPath}" to match the public eve shape.`,
    );
    return hydrateResolvedChannel(definition, channelDefinition);
  } catch (error) {
    if (error instanceof ResolveAgentError) {
      throw error;
    }
    throw new ResolveAgentError(
      `Failed to attach the channel definition from "${definition.logicalPath}": ${toErrorMessage(error)}`,
      {
        logicalPath: definition.logicalPath,
        sourceId: definition.sourceId,
      },
    );
  }
}

function resolveHttpRoute(
  definition: CompiledChannelDefinition,
  route: RouteDefinition | undefined,
) {
  if (route === undefined || definition.method === "WEBSOCKET" || !isHttpRouteDefinition(route)) {
    return undefined;
  }
  return route;
}

function resolveWebSocketRoute(
  definition: CompiledChannelDefinition,
  route: RouteDefinition | undefined,
) {
  if (
    route === undefined ||
    definition.method !== "WEBSOCKET" ||
    !isWebSocketRouteDefinition(route)
  ) {
    return undefined;
  }
  return route;
}
