import type { H3Event } from "nitro";
import { getRouterParams } from "nitro/h3";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import {
  context as otelContext,
  trace as otelTrace,
  type SpanContext,
} from "#compiled/@opentelemetry/api/index.js";
import type { RouteContext } from "#public/definitions/channel.js";
import { getChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import type { RouteHandlerArgs, WebSocketRouteHooks } from "#channel/routes.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import { createAgentDescriptionRouteArgs } from "#channel/agent-description.js";
import { createChannelRouteArgs } from "#channel/route-args.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  readVercelRequestId,
  resolveAcceptedDeploymentId,
  resolveRequestIp,
  withDevelopmentVercelOidcContext,
} from "#internal/nitro/routes/request-context.js";
import {
  type NitroArtifactsConfig,
  resolveNitroCompiledArtifactsSource,
} from "#internal/nitro/routes/runtime-artifacts.js";
import {
  traceChannelRequest,
  type ChannelRequestTrace,
} from "#internal/nitro/routes/channel-request-instrumentation.js";
import {
  resolveNitroChannelRuntimeBundle,
  type NitroChannelRuntimeBundle,
} from "#internal/nitro/routes/runtime-stack.js";
import { createRouteInvokeTool } from "#internal/nitro/routes/route-invoke-tool.js";
import { routeErrorResponse } from "#internal/nitro/routes/route-response.js";

const log = createLogger("channel.dispatch");

export async function dispatchChannelRequest(
  event: H3Event,
  routeKey: string,
  config: NitroArtifactsConfig,
): Promise<Response> {
  return await traceChannelRequest({ request: event.req, routeKey }, async (span) => {
    const requestTraceContext =
      span?.reference ?? otelTrace.getSpan(otelContext.active())?.spanContext();
    const route = await prepareChannelRoute({
      config,
      event,
      requestTraceContext,
      routeKey,
      span,
      websocket: false,
    });

    if (route === undefined) {
      return routeErrorResponse(404, "No matching channel for this request.");
    }

    try {
      return await withDevelopmentVercelOidcContext(config, event.req, async () => {
        if (route.channel.handler) {
          return await route.channel.handler(event.req, route.args);
        }

        const ctx: RouteContext = {
          waitUntil: route.args.waitUntil,
          params: route.args.params,
          requestIp: route.args.requestIp,
        };

        return await route.channel.fetch(event.req, ctx);
      });
    } catch (error) {
      const commandError = sessionCommandErrorResponse(error);
      if (commandError !== undefined) return commandError;
      const errorId = logError(log, "channel handler threw", error, {
        routeKey,
        channel: route.channel.name,
      });
      return routeErrorResponse(500, "Channel handler failed.", { errorId });
    }
  });
}

export async function dispatchChannelWebSocketRequest(
  event: H3Event,
  routeKey: string,
  config: NitroArtifactsConfig,
): Promise<WebSocketRouteHooks> {
  const route = await prepareChannelRoute({
    config,
    event,
    requestTraceContext: undefined,
    routeKey,
    span: undefined,
    websocket: true,
  });

  const websocket = route?.websocket;
  if (route === undefined || websocket === undefined) {
    return rejectWebSocketUpgrade(
      { error: "No matching websocket channel for this request.", ok: false },
      404,
    );
  }

  try {
    return await withDevelopmentVercelOidcContext(
      config,
      event.req,
      async () => await websocket(event.req, route.args),
    );
  } catch (error) {
    const errorId = logError(log, "channel websocket handler threw", error, {
      routeKey,
      channel: route.channel.name,
    });
    return rejectWebSocketUpgrade(
      { error: "Channel websocket handler failed.", errorId, ok: false },
      500,
    );
  }
}

interface PreparedChannelRoute {
  readonly args: RouteHandlerArgs;
  readonly channel: ResolvedChannelDefinition;
  readonly websocket?: ResolvedChannelDefinition["websocket"];
}

async function prepareChannelRoute(input: {
  readonly config: NitroArtifactsConfig;
  readonly event: H3Event;
  readonly requestTraceContext: SpanContext | undefined;
  readonly routeKey: string;
  readonly span: ChannelRequestTrace | undefined;
  readonly websocket: boolean;
}): Promise<PreparedChannelRoute | undefined> {
  const bundle = await resolveNitroChannelRuntimeBundle(input.config);
  const channel = channelsByRouteKey(bundle.channels).get(input.routeKey);
  if (channel === undefined) return undefined;
  if (input.websocket && channel.websocket === undefined) return undefined;

  const channelKind = getChannelInstrumentationKind(channel.definition) ?? channel.adapter?.kind;
  input.span?.channel({ channelName: channel.name });
  input.span?.channel({ channelKind });

  const args = await buildRouteArgs({
    bundle,
    channel,
    channelKind: channelKind ?? "channel",
    config: input.config,
    event: input.event,
    params: getRouterParams(input.event, { decode: true }),
    requestTraceContext: input.requestTraceContext,
    routeKey: input.routeKey,
  });

  return { args, channel, websocket: channel.websocket };
}

async function buildRouteArgs(input: {
  readonly bundle: NitroChannelRuntimeBundle;
  readonly channel: ResolvedChannelDefinition;
  readonly channelKind: string;
  readonly config: NitroArtifactsConfig;
  readonly event: H3Event;
  readonly params: Record<string, string>;
  readonly requestTraceContext: SpanContext | undefined;
  readonly routeKey: string;
}): Promise<RouteHandlerArgs> {
  const { bundle, channel, channelKind, config, event, params, requestTraceContext } = input;
  const channelName = channel.name;
  const requestId = readVercelRequestId(event.req.headers);
  const requestIp = resolveRequestIp(event, config);
  const waitUntil = (task: Promise<unknown>) => {
    event.waitUntil(
      Promise.resolve(task).catch((error: unknown) => {
        logError(log, "channel background task failed", error, {
          routeKey: input.routeKey,
          channel: channelName,
        });
      }),
    );
  };
  const adapter = channel.adapter ?? { kind: "channel" };
  const deliverySource = {
    acceptedDeploymentId: await resolveAcceptedDeploymentId(config),
    channelKind,
    channelName,
    requestId,
    requestTraceContext:
      requestTraceContext === undefined
        ? undefined
        : {
            spanId: requestTraceContext.spanId,
            traceFlags: requestTraceContext.traceFlags,
            traceId: requestTraceContext.traceId,
          },
  };
  const to = createCrossChannelToFn(
    bundle.runtime,
    toCrossChannelTargets(bundle.channels),
    deliverySource,
  );

  const agent = createAgentDescriptionRouteArgs(() => resolveNitroCompiledArtifactsSource(config));
  return createChannelRouteArgs({
    adapter,
    compiledArtifactsSource: () => resolveNitroCompiledArtifactsSource(config),
    agent: {
      ...agent.args,
      invokeTool: createRouteInvokeTool({
        agentName: bundle.agentName,
        config,
        origin: { adapter, agentName: bundle.agentName, channelName },
        requestUrl: event.req.url,
      }),
    },
    agentInfo: async () => {
      const { handleAgentInfoRequest } = await import("#internal/nitro/routes/info.js");
      return await handleAgentInfoRequest(config);
    },
    agentName: bundle.agentName,
    deliverySource,
    params,
    remoteAgentStreamHeaders: bundle.resolveRemoteAgentStreamHeaders,
    requestIp,
    runtime: bundle.runtime,
    skillFiles: agent.skillFiles,
    subscriptionCatalog: channel.definition?.catalog,
    to,
    turnPolicy: channel.turnPolicy,
    waitUntil,
  });
}

function rejectWebSocketUpgrade(
  body: Record<string, unknown>,
  status: number,
): WebSocketRouteHooks {
  return {
    upgrade() {
      throw Response.json(body, { status });
    },
  };
}

const routeKeyIndexes = new WeakMap<
  readonly ResolvedChannelDefinition[],
  ReadonlyMap<string, ResolvedChannelDefinition>
>();

function channelsByRouteKey(
  channels: readonly ResolvedChannelDefinition[],
): ReadonlyMap<string, ResolvedChannelDefinition> {
  let index = routeKeyIndexes.get(channels);
  if (index === undefined) {
    const byRouteKey = new Map<string, ResolvedChannelDefinition>();
    for (const channel of channels) {
      const routeKey = `${channel.method.toUpperCase()} ${channel.urlPath}`;
      if (!byRouteKey.has(routeKey)) byRouteKey.set(routeKey, channel);
    }
    index = byRouteKey;
    routeKeyIndexes.set(channels, index);
  }
  return index;
}
