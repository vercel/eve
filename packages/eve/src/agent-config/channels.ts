import {
  getChannelBuildMetadata,
  isCompiledChannel,
  setChannelInstrumentationKind,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import { isHttpRouteDefinition, isWebSocketRouteDefinition } from "#channel/routes.js";
import {
  defineChannel,
  isDisabledRouteSentinel,
  type ChannelDefinition,
} from "#definitions/authoring/channel.js";
import type { ChannelRouteDescriptor } from "#shared/host-metadata.js";
import { definedFields } from "#shared/objects.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";
import type { ResolvedChannelDefinition, RuntimeChannelInput } from "./types.js";

const inlineMeta = (logicalPath: string) => ({
  exportName: "default" as const,
  logicalPath,
  sourceId: logicalPath,
  sourceKind: "module" as const,
});

export function resolveChannelsFromConfig(
  channels: Readonly<Record<string, RuntimeChannelInput>> | undefined,
  _agentName = "agent",
): readonly ResolvedChannelDefinition[] {
  if (channels === undefined) return [];
  const out: ResolvedChannelDefinition[] = [];
  for (const [channelName, rawInput] of Object.entries(channels)) {
    const input =
      typeof rawInput === "function" ? (rawInput as () => RuntimeChannelInput)() : rawInput;
    if (isDisabledRouteSentinel(input)) continue;
    const compiled: CompiledChannel<any, any, any> = isCompiledChannel(input)
      ? input
      : (defineChannel(input as ChannelDefinition<any, any, any, any>) as CompiledChannel<
          any,
          any,
          any
        >);
    const channelKind = `channel:${channelName}`;
    setChannelInstrumentationKind(compiled, channelKind);
    const adapter =
      compiled.adapter && compiled.adapter.kind !== HTTP_ADAPTER_KIND
        ? Object.assign(Object.create(Object.getPrototypeOf(compiled.adapter)), compiled.adapter, {
            kind: channelKind,
          })
        : compiled.adapter;
    const buildMeta = getChannelBuildMetadata(compiled, channelName);
    const vercelConnect = extractVercelConnectMetadata(
      (compiled as { readonly vercelConnect?: unknown }).vercelConnect ??
        buildMeta?.externalCredentials,
    );
    const base = definedFields({
      ...inlineMeta(`channels/${channelName}.ts`),
      adapter,
      adapterKind: adapter?.kind ?? channelKind,
      definition: compiled,
      manifest: buildMeta?.manifest,
      name: channelName,
      receive: compiled.receive,
      turnPolicy: compiled.turnPolicy,
      vercelConnect,
    });
    const routes = compiled.routes ?? [];
    if (routes.length === 0) {
      out.push({
        ...base,
        fetch: async () => new Response(null, { status: 404 }),
        method: "POST",
        urlPath: "/",
      });
      continue;
    }
    for (const route of routes) {
      if (isDisabledRouteSentinel(route)) continue;
      if (readWorkflowFunctionId(route.handler) !== undefined) {
        throw new Error(
          `channels/${channelName}.ts (${route.method} ${route.path}): ${workflowCallbackErrorMessage("channel")}`,
        );
      }
      const httpRoute =
        route.method !== "WEBSOCKET" && isHttpRouteDefinition(route) ? route : undefined;
      const wsRoute =
        route.method === "WEBSOCKET" && isWebSocketRouteDefinition(route) ? route : undefined;
      out.push(
        definedFields({
          ...base,
          cors:
            (route as { readonly cors?: ResolvedChannelDefinition["cors"] }).cors ?? compiled.cors,
          fetch: async (req: Request, ctx: any) =>
            httpRoute
              ? httpRoute.handler(req, ctx)
              : Response.json({ error: "No matching route handler.", ok: false }, { status: 404 }),
          handler: httpRoute?.handler,
          method: route.method,
          urlPath: route.path,
          websocket: wsRoute?.handler,
        }),
      );
    }
  }
  return out;
}

export function toChannelRouteDescriptors(
  channels: readonly ResolvedChannelDefinition[],
  bindings?: Readonly<Record<string, { readonly logicalPath: string }>>,
  channelSlotSourceIds?: Readonly<Record<string, string>>,
): ChannelRouteDescriptor[] {
  return channels.map((ch) => {
    const sid = channelSlotSourceIds?.[ch.name] ?? ch.sourceId;
    return definedFields<ChannelRouteDescriptor>({
      adapterKind: ch.adapter?.kind,
      cors: ch.cors,
      exportName: ch.exportName ?? "default",
      kind: "channel",
      logicalPath: bindings?.[sid]?.logicalPath ?? ch.logicalPath,
      manifest: ch.manifest,
      method: ch.method,
      name: ch.name,
      sourceId: sid,
      sourceKind: "module",
      urlPath: ch.urlPath,
      vercelConnect: ch.vercelConnect,
    });
  });
}
