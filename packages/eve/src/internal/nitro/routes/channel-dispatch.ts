import type { H3Event } from "nitro";
import { getRouterParams, handleCors, type CorsOptions } from "nitro/h3";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import {
  context as otelContext,
  trace as otelTrace,
  type SpanContext,
} from "#compiled/@opentelemetry/api/index.js";
import type { RouteContext } from "#definitions/authoring/channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import { getChannelInstrumentationKind } from "#channel/compiled-channel.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import type { RouteHandlerArgs, WebSocketRouteHooks } from "#channel/routes.js";
import type { InvokeToolFn } from "#channel/invoke-tool.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import type { AgentDescriptionRouteArgs } from "#channel/agent-description.js";
import type { SkillFileSource } from "#channel/skill-files.js";
import { createChannelRouteArgs } from "#channel/route-args.js";
import { HttpError } from "#channel/http-error.js";
import { createLogger, logError } from "#context/logging.js";
import { readTrustedDevelopmentClientAddress } from "#internal/http/dev-client-address.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { traceChannelRequest } from "#internal/nitro/routes/channel-request-instrumentation.js";
import { resolveNitroChannelRuntimeBundle } from "#internal/nitro/routes/runtime-stack.js";
import { readVercelProjectLink } from "#internal/vercel/project-link.js";
import { withVercelOidcProjectResolver } from "#channel/auth/vercel-oidc-project.js";
import { withLocalDevRequestScope } from "#services/dev-client/local-dev-capability.js";

const log = createLogger("channel.dispatch");

function toH3CorsOptions(cors: NormalizedChannelCorsOptions): CorsOptions {
  return {
    ...(cors.origin !== undefined && {
      origin: typeof cors.origin === "string" ? cors.origin : [...cors.origin],
    }),
    ...(cors.allowHeaders !== undefined && {
      allowHeaders:
        typeof cors.allowHeaders === "string" ? cors.allowHeaders : [...cors.allowHeaders],
    }),
    ...(cors.exposeHeaders !== undefined && {
      exposeHeaders:
        typeof cors.exposeHeaders === "string" ? cors.exposeHeaders : [...cors.exposeHeaders],
    }),
    ...(cors.methods !== undefined && {
      methods: typeof cors.methods === "string" ? cors.methods : [...cors.methods],
    }),
    ...(cors.credentials !== undefined && { credentials: cors.credentials }),
    ...(cors.maxAge !== undefined && { maxAge: cors.maxAge }),
    ...(cors.preflight !== undefined && { preflight: { ...cors.preflight } }),
  };
}

function applyChannelCors(
  event: H3Event,
  cors: NormalizedChannelCorsOptions,
): Response | undefined {
  const preflight = handleCors(event, toH3CorsOptions(cors));
  return preflight === false
    ? undefined
    : new Response(null, { headers: event.res.headers, status: preflight.status ?? 204 });
}

function decodeRouteParams(event: H3Event): Record<string, string> | undefined {
  try {
    return getRouterParams(event, { decode: true });
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

export async function dispatchChannelRequest(
  event: H3Event,
  routeKey: string,
  config: NitroArtifactsConfig,
): Promise<Response> {
  const params = decodeRouteParams(event);
  if (params === undefined) {
    return Response.json({ error: "Malformed request path.", ok: false }, { status: 400 });
  }

  return await traceChannelRequest({ request: event.req, routeKey }, async (span) => {
    const requestTraceContext =
      span?.reference ?? otelTrace.getSpan(otelContext.active())?.spanContext();
    const bundle = await resolveBundleForRequest(config, event.req, routeKey);
    if (bundle instanceof Response) return bundle;
    const matchedChannel = channelsByRouteKey(bundle.channels).get(routeKey);

    if (matchedChannel === undefined) {
      return Response.json(
        { error: "No matching channel for this request.", ok: false },
        { status: 404 },
      );
    }

    if (matchedChannel.cors !== undefined) {
      const preflight = applyChannelCors(event, matchedChannel.cors);
      if (preflight !== undefined) return preflight;
    }

    span?.channel({ channelName: matchedChannel.name });
    const channelKind =
      getChannelInstrumentationKind(matchedChannel.definition) ?? matchedChannel.adapter?.kind;
    if (channelKind !== undefined) {
      span?.channel({ channelKind });
    }

    const args = await buildRouteArgs({
      bundle,
      channel: matchedChannel,
      channelKind: channelKind ?? "channel",
      config,
      event,
      params,
      requestTraceContext,
      routeKey,
    });

    try {
      return await withDevelopmentVercelOidcContext(config, event.req, async () => {
        if (matchedChannel.handler) {
          return await matchedChannel.handler(event.req, args);
        }

        const ctx: RouteContext = {
          waitUntil: args.waitUntil,
          params: args.params,
          requestIp: args.requestIp,
        };

        return await matchedChannel.fetch(event.req, ctx);
      });
    } catch (error) {
      const commandError = sessionCommandErrorResponse(error);
      if (commandError !== undefined) return commandError;
      const errorId = logError(log, "channel handler threw", error, {
        routeKey,
        channel: matchedChannel.name,
      });
      return Response.json(
        { error: "Channel handler failed.", errorId, ok: false },
        { status: 500 },
      );
    }
  });
}

export async function dispatchChannelPreflightRequest(
  event: H3Event,
  urlPath: string,
  config: NitroArtifactsConfig,
): Promise<Response> {
  const bundle = await resolveBundleForRequest(config, event.req, `OPTIONS ${urlPath}`);
  if (bundle instanceof Response) return bundle;
  const channel = bundle.channels.find(
    (candidate) =>
      candidate.method !== "WEBSOCKET" &&
      candidate.urlPath === urlPath &&
      candidate.cors !== undefined,
  );
  if (channel?.cors === undefined) {
    return Response.json(
      { error: "No matching channel for this request.", ok: false },
      { status: 404 },
    );
  }
  return applyChannelCors(event, channel.cors) ?? new Response(null, { status: 204 });
}

export async function dispatchChannelWebSocketRequest(
  event: H3Event,
  routeKey: string,
  config: NitroArtifactsConfig,
): Promise<WebSocketRouteHooks> {
  const params = decodeRouteParams(event);
  if (params === undefined) {
    return rejectWebSocketUpgrade({ error: "Malformed request path.", ok: false }, 400);
  }

  const bundle = await resolveBundleForRequest(config, event.req, routeKey);
  if (bundle instanceof Response) return rejectWebSocketUpgradeWith(bundle);
  const matchedChannel = channelsByRouteKey(bundle.channels).get(routeKey);

  if (matchedChannel === undefined || matchedChannel.websocket === undefined) {
    return rejectWebSocketUpgrade(
      { error: "No matching websocket channel for this request.", ok: false },
      404,
    );
  }

  const websocket = matchedChannel.websocket;
  const channelKind =
    getChannelInstrumentationKind(matchedChannel.definition) ??
    matchedChannel.adapter?.kind ??
    "channel";
  const args = await buildRouteArgs({
    bundle,
    channel: matchedChannel,
    channelKind,
    config,
    event,
    params,
    requestTraceContext: undefined,
    routeKey,
  });

  try {
    return await withDevelopmentVercelOidcContext(
      config,
      event.req,
      async () => await websocket(event.req, args),
    );
  } catch (error) {
    const errorId = logError(log, "channel websocket handler threw", error, {
      routeKey,
      channel: matchedChannel.name,
    });
    return rejectWebSocketUpgrade(
      { error: "Channel websocket handler failed.", errorId, ok: false },
      500,
    );
  }
}

export async function withDevelopmentVercelOidcContext<T>(
  config: NitroArtifactsConfig,
  request: Request,
  callback: () => Promise<T>,
): Promise<T> {
  if (config.kind !== "development") {
    return await callback();
  }

  return await withLocalDevRequestScope(
    request,
    async () =>
      await withVercelOidcProjectResolver(
        {
          request,
          resolveCurrentProject: async () => {
            const link = await readVercelProjectLink(config.appRoot);
            return link === undefined
              ? undefined
              : { environment: "development", projectId: link.projectId };
          },
        },
        callback,
      ),
  );
}

type ResolvedChannelRuntimeBundle = Awaited<ReturnType<typeof resolveNitroChannelRuntimeBundle>>;

async function resolveBundleForRequest(
  config: NitroArtifactsConfig,
  request: Request,
  routeKey: string,
): Promise<ResolvedChannelRuntimeBundle | Response> {
  try {
    return await resolveNitroChannelRuntimeBundle(config, request);
  } catch (error) {
    if (HttpError.is(error)) return error.response;
    const errorId = logError(log, "channel runtime bundle resolution failed", error, { routeKey });
    return Response.json(
      { error: "The agent could not be loaded for this request.", errorId, ok: false },
      { status: 500 },
    );
  }
}

async function buildRouteArgs(input: {
  readonly bundle: ResolvedChannelRuntimeBundle;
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
  const requestIp = extractRequestIp(event, config);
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
  const acceptedDeploymentId = await resolveAcceptedDeploymentId(config);
  const deliverySource = {
    acceptedDeploymentId,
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

  const inProcessGraph =
    config.kind === "development" && config.inProcess !== undefined ? config.inProcess : undefined;
  const inProcessSource = inProcessGraph?.getAgent().compiled?.compiledArtifactsSource;
  const hasPureMemorySkills =
    inProcessSource?.kind === "memory" &&
    inProcessSource.graph.root.agent.workspaceResourceRoot.contentHash === undefined;
  let agentDescriptionPromise:
    | Promise<{
        readonly args: AgentDescriptionRouteArgs;
        readonly skillFiles: SkillFileSource;
      }>
    | undefined;
  const loadAgentDescription = () =>
    (agentDescriptionPromise ??= (async () => {
      if (bundle.compiledArtifactsSource === undefined && inProcessGraph !== undefined) {
        const current = inProcessGraph.getAgent();
        const cfg = current.config;
        const name = current.name ?? current.id;
        return {
          args: {
            describe: async () => ({
              description: cfg?.description ?? "",
              name,
              skills: [],
              tools: [],
            }),
            listSkillFiles: async () => [],
            readSkill: async () => {
              throw new Error("Skill file not found.");
            },
          },
          skillFiles: {
            listDirectories: async () => [],
            listFiles: async () => [],
            readFile: async () => {
              throw new Error("Skill file not found.");
            },
          },
        };
      }
      const { createAgentDescriptionRouteArgs, createResolvedAgentDescriptionRouteArgs } =
        await import("#channel/agent-description.js");
      return hasPureMemorySkills
        ? createResolvedAgentDescriptionRouteArgs(() => {
            const current = inProcessGraph!.getAgent();
            if (current.compiled === undefined) {
              throw new Error("In-process development agent is missing a compiled runtime bundle.");
            }
            return {
              agent: current.compiled.resolvedAgent,
              fallbackName: current.name ?? current.id,
            };
          })
        : createAgentDescriptionRouteArgs(() => bundle.compiledArtifactsSource!);
    })().catch((error) => {
      agentDescriptionPromise = undefined;
      throw error;
    }));
  const lazySkillFiles: SkillFileSource = {
    listDirectories: async (skill) =>
      await (await loadAgentDescription()).skillFiles.listDirectories(skill),
    listFiles: async (skill) => await (await loadAgentDescription()).skillFiles.listFiles(skill),
    readFile: async (skill, path) =>
      await (await loadAgentDescription()).skillFiles.readFile(skill, path),
  };
  let invokeToolPromise: Promise<InvokeToolFn> | undefined;
  const loadInvokeTool = () =>
    (invokeToolPromise ??= import("#internal/nitro/routes/route-invoke-tool.js")
      .then(({ createRouteInvokeTool }) => {
        if (bundle.compiledArtifactsSource === undefined) {
          throw new Error("Direct route tool invocation requires a compiled agent bundle.");
        }
        return createRouteInvokeTool({
          agentName: bundle.agentName,
          compiledArtifactsSource: bundle.compiledArtifactsSource,
          config,
          origin: { adapter, agentName: bundle.agentName, channelName },
          requestUrl: event.req.url,
        });
      })
      .catch((error) => {
        invokeToolPromise = undefined;
        throw error;
      }));
  return createChannelRouteArgs({
    adapter,
    ...(bundle.compiledArtifactsSource !== undefined && {
      compiledArtifactsSource: () => bundle.compiledArtifactsSource!,
    }),
    agent: {
      describe: async () => await (await loadAgentDescription()).args.describe(),
      listSkillFiles: async (skill) =>
        await (await loadAgentDescription()).args.listSkillFiles(skill),
      readSkill: async (skill, path) =>
        await (await loadAgentDescription()).args.readSkill(skill, path),
      invokeTool: async (name, toolInput, options) =>
        await (
          await loadInvokeTool()
        )(name, toolInput, options),
    },
    agentInfo: async () => {
      if (bundle.compiledArtifactsSource === undefined && inProcessGraph !== undefined) {
        const { createConfigAgentInfoPayload } = await import("#internal/nitro/routes/info.js");
        const payload = await createConfigAgentInfoPayload({
          agent: inProcessGraph.getAgent(),
          appRoot: config.kind === "development" ? config.appRoot : process.cwd(),
          mode: config.kind,
        });
        return new Response(JSON.stringify(payload), {
          headers: {
            "cache-control": "no-store",
            "content-type": "application/json; charset=utf-8",
          },
        });
      }
      const { handleAgentInfoRequest } = await import("#internal/nitro/routes/info.js");
      return await handleAgentInfoRequest(config, bundle.compiledArtifactsSource!);
    },
    agentName: bundle.agentName,
    deliverySource,
    params,
    remoteAgentStreamHeaders: bundle.resolveRemoteAgentStreamHeaders,
    requestIp,
    runtime: bundle.runtime,
    skillFiles: lazySkillFiles,
    subscriptionCatalog: channel.definition?.catalog,
    to,
    turnPolicy: channel.turnPolicy,
    waitUntil,
  });
}

export async function resolveAcceptedDeploymentId(
  config: NitroArtifactsConfig,
): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0) return validateDeploymentId(hosted);

  if (config.kind === "development") {
    return undefined;
  }
  const { workflowRuns } = await import("#hosts/runtime/workflow-host.js");
  return validateDeploymentId(await workflowRuns.getWorldDeploymentId());
}

function validateDeploymentId(deploymentId: string): string {
  if (deploymentId.length === 0 || deploymentId === "latest") {
    throw new Error("Channel ingress could not resolve an exact deployment id.");
  }
  return deploymentId;
}

export function readVercelRequestId(headers: Headers): string | undefined {
  const requestId = headers.get("x-vercel-id")?.trim();
  return requestId === "" ? undefined : requestId;
}

function rejectWebSocketUpgrade(
  body: Record<string, unknown>,
  status: number,
): WebSocketRouteHooks {
  return rejectWebSocketUpgradeWith(Response.json(body, { status }));
}

function rejectWebSocketUpgradeWith(response: Response): WebSocketRouteHooks {
  return {
    upgrade() {
      throw response;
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

function extractRequestIp(event: H3Event, config: NitroArtifactsConfig): string | null {
  if (config.kind === "development") {
    const trusted = readTrustedDevelopmentClientAddress(
      event.req.headers,
      process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
    );
    if (trusted !== undefined) {
      return trusted;
    }
  }
  return extractSocketIp(event);
}

function extractSocketIp(event: H3Event): string | null {
  const ip = event.req.ip;
  return typeof ip === "string" && ip.length > 0 ? ip : null;
}
