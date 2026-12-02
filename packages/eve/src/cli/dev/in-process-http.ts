import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import type { ChannelAdapter } from "#channel/adapter.js";
import {
  getChannelInstrumentationKind,
  isCompiledChannel,
  setChannelInstrumentationKind,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import { sessionAuthFromResult } from "#channel/auth/result.js";
import { createCrossChannelToFn, type CrossChannelTarget } from "#channel/cross-channel-receive.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { createChannelRouteArgs } from "#channel/route-args.js";
import type { HttpRouteDefinition } from "#channel/routes.js";
import { expectScheduleRun, ScheduleDispatcher } from "#channel/schedule.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { CompiledChannelPreflightDefinition } from "#compiler/manifest.js";
import { eveChannel } from "#eve-channel/index.js";
import { parseOptionalJsonRequest, rejectUnknownFields } from "#eve-channel/request.js";
import { getEveChannelAuth, sessionCommandErrorResponse } from "#eve-channel/support.js";
import type { EveAuthResult } from "#eve-channel/types.js";
import { createInProcessRouteTools } from "#cli/dev/in-process-route-tools.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import { resolveRemoteAgentStreamHeaders } from "#execution/agent-sessions/remote.js";
import { registerInProcessRuntime, registerInProcessSubscriptions } from "#execution/hosts.js";
import { createInProcessRuntime, type InProcessRuntime } from "#execution/in-process/runtime.js";
import { passThroughBoundary } from "#execution/in-process/step-boundary.js";
import { createInProcessSubscriptionOwners } from "#execution/in-process/subscriptions.js";
import { dispatchInProcessWebhook } from "#execution/in-process/workflow-shim.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { handleDevelopmentModelCredentialRequest } from "#internal/model-auth/development-broker-server.js";
import { stampDevelopmentClientAddress } from "#internal/nitro/dev-client-address.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { handleConnectionEventRequest } from "#internal/nitro/routes/connection-events.js";
import { checkJsonBounds } from "#shared/json.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN,
  EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH,
  EVE_DEV_SESSION_ROUTE_PATH,
} from "#protocol/routes.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import { localDev, routeAuth } from "#public/channels/auth.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import { loadResolvedCompiledSchedules } from "#runtime/schedules/resolve-schedule.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { InvalidSessionHistoryError, validateSessionHistory } from "#shared/session-history.js";
import { parseToolStubs } from "#tool-stubs/rules.js";
import { InvalidToolStubTargetError } from "#tool-stubs/validate-targets.js";

const log = createLogger("cli.dev.in-process-http");

export interface InProcessHttpServerOptions {
  readonly agent: SessionAgent;
  readonly agentInfo?: AgentInfoResult;
  readonly agentRoot?: string;
  readonly appRoot?: string;
  readonly channel?: ReturnType<typeof eveChannel>;
  readonly channels?: Readonly<Record<string, CompiledChannel>>;
  readonly getAgent?: () => SessionAgent;
  readonly caller?: SessionAuthContext;
  readonly host?: string;
  readonly onReload?: () => Promise<string>;
  readonly onSuspend?: () => void;
  readonly onResume?: () => Promise<void>;
  readonly readAgentInfo?: () => Promise<AgentInfoResult | undefined>;
  readonly port?: number;
  readonly readRevision?: () => Promise<string>;
  readonly server?: Server;
  readonly serverId?: string;
  readonly useCompiledChannels?: boolean;
}

export interface InProcessHttpServerHandle {
  readonly port: number;
  readonly runtime: InProcessRuntime;
  readonly url: string;
  close(): Promise<void>;
}

export async function startInProcessHttpServer(
  options: InProcessHttpServerOptions,
): Promise<InProcessHttpServerHandle> {
  const { agent } = options;
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const caller: SessionAuthContext = options.caller ?? {
    attributes: {},
    authenticator: "eve-dev",
    issuer: "eve-dev",
    principalId: "local-developer",
    principalType: "user",
    subject: "local-developer",
  };
  const defaultEveChannel =
    options.channel ??
    eveChannel({
      auth: async (): Promise<EveAuthResult> => ({ ...caller, allowAgentInfo: true }),
    });
  interface MountedRoute {
    readonly adapter: ChannelAdapter;
    readonly channel: CompiledChannel;
    readonly channelName: string;
    readonly cors?: NormalizedChannelCorsOptions;
    readonly route: HttpRouteDefinition;
  }
  interface ChannelRoutingSnapshot {
    readonly agent: SessionAgent;
    readonly allChannels: Record<string, CompiledChannel>;
    readonly crossChannelTargets: CrossChannelTarget[];
    readonly extraAdapters: Map<string, ChannelAdapter>;
    readonly mountedRoutes: MountedRoute[];
    readonly preflightRoutes: readonly CompiledChannelPreflightDefinition[];
    to?: ReturnType<typeof createCrossChannelToFn>;
  }
  const getAgent = options.getAgent ?? (() => agent);
  let runtime!: ReturnType<typeof createInProcessRuntime>;
  const buildChannelSnapshot = (current: SessionAgent): ChannelRoutingSnapshot => {
    const allChannels: Record<string, CompiledChannel> = {};
    const compiledChannels =
      options.useCompiledChannels === true ? current.compiled?.resolvedAgent.channels : undefined;
    if (compiledChannels !== undefined) {
      for (const entry of compiledChannels) {
        if (entry.definition !== undefined && isCompiledChannel(entry.definition)) {
          if (entry.name !== "eve") {
            setChannelInstrumentationKind(entry.definition, `channel:${entry.name}`);
          }
          allChannels[entry.name] = entry.definition;
        }
      }
    } else if (options.channels !== undefined) {
      Object.assign(allChannels, options.channels);
    }
    if (allChannels.eve === undefined && isCompiledChannel(defaultEveChannel)) {
      allChannels.eve = defaultEveChannel;
    }
    const extraAdapters = new Map<string, ChannelAdapter>();
    const crossChannelTargets: CrossChannelTarget[] = [];
    for (const [name, ch] of Object.entries(allChannels)) {
      const chAdapter: ChannelAdapter = isCompiledChannel(ch) ? ch.adapter : { kind: "http" };
      extraAdapters.set(chAdapter.kind, chAdapter);
      crossChannelTargets.push({
        adapter: chAdapter,
        definition: ch,
        name,
        receive: ch.receive,
        turnPolicy: ch.turnPolicy,
      });
    }
    const manifest =
      current.compiled?.compiledArtifactsSource.kind === "memory"
        ? current.compiled.compiledArtifactsSource.manifest
        : undefined;
    const mountedRoutes: MountedRoute[] = [];
    const mountedChannels = new Set<string>();
    if (manifest !== undefined && compiledChannels !== undefined) {
      for (const eff of manifest.channelRoutes.effective) {
        if (eff.method === "WEBSOCKET") continue;
        const resolved = compiledChannels.find(
          (candidate) =>
            candidate.sourceId === eff.sourceId &&
            candidate.method === eff.method &&
            candidate.urlPath === eff.urlPath,
        );
        const ch = resolved?.definition ?? allChannels[eff.name];
        if (ch === undefined || !isCompiledChannel(ch)) continue;
        const route = ch.routes.find(
          (candidate): candidate is HttpRouteDefinition =>
            candidate.transport !== "websocket" &&
            candidate.method === eff.method &&
            candidate.path === eff.urlPath,
        );
        if (route === undefined) continue;
        mountedChannels.add(eff.name);
        mountedRoutes.push({
          adapter: ch.adapter,
          channel: ch,
          channelName: eff.name,
          cors: eff.cors,
          route,
        });
      }
    }
    for (const [name, ch] of Object.entries(allChannels)) {
      if (mountedChannels.has(name)) continue;
      const chAdapter: ChannelAdapter = isCompiledChannel(ch) ? ch.adapter : { kind: "http" };
      for (const route of ch.routes) {
        if (route.transport === "websocket") continue;
        mountedRoutes.push({
          adapter: chAdapter,
          channel: ch,
          channelName: name,
          route,
        });
      }
    }
    return {
      agent: current,
      allChannels,
      crossChannelTargets,
      extraAdapters,
      mountedRoutes,
      preflightRoutes: manifest?.channelRoutes.preflight ?? [],
    };
  };
  let cachedSnapshot: ChannelRoutingSnapshot | undefined;
  const getChannelSnapshot = (): ChannelRoutingSnapshot => {
    const current = getAgent();
    if (cachedSnapshot === undefined || cachedSnapshot.agent !== current) {
      cachedSnapshot = buildChannelSnapshot(current);
    }
    return cachedSnapshot;
  };
  const liveAgent: SessionAgent = new Proxy(agent, {
    get(_target, prop) {
      if (prop === "crossChannelTargets") return getChannelSnapshot().crossChannelTargets;
      if (prop === "crossChannelRuntime") return runtime;
      const current = getAgent();
      if (prop === "adapters") {
        const merged = new Map(current.adapters.adaptersByKind);
        for (const [kind, chAdapter] of getChannelSnapshot().extraAdapters) {
          merged.set(kind, chAdapter);
        }
        return { adaptersByKind: merged };
      }
      const value = Reflect.get(current, prop, current);
      return typeof value === "function" ? value.bind(current) : value;
    },
  });
  let handleRequest: (
    request: Request,
    requestIp?: string | null,
  ) => Promise<Response> = async () =>
    Response.json({ error: "Server starting.", ok: false }, { status: 503 });
  const server =
    options.server ??
    createServer((req, res) => {
      void serveNodeRequest(req, res, handleRequest);
    });
  if (options.server !== undefined) {
    server.on("request", (req, res) => {
      void serveNodeRequest(req, res, handleRequest);
    });
  } else {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  }
  const address = server.address() as AddressInfo;
  const boundHost =
    address.address === "0.0.0.0" || address.address === "::" ? "127.0.0.1" : address.address;
  const url = `http://${boundHost}:${address.port}`;

  const previousDevSecret = process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
  if (!previousDevSecret) {
    process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] = randomUUID();
  }
  const release = agent.reference.kind === "runtime" ? holdSessionAgent(agent) : () => {};
  runtime = createInProcessRuntime(
    { agent: liveAgent },
    { callbackBaseUrl: url, stepBoundary: passThroughBoundary },
  );
  const subscriptions = createInProcessSubscriptionOwners({ runtime });
  const unregisterRuntime = registerInProcessRuntime(runtime);
  const unregisterSubscriptions = registerInProcessSubscriptions(subscriptions.owners);
  const routeTools = createInProcessRouteTools({
    agentRoot: options.agentRoot,
    callbackBaseUrl: url,
    getAgent,
  });

  handleRequest = async (request: Request, requestIp: string | null = null): Promise<Response> => {
    const devSecret = process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
    if (options.appRoot !== undefined && devSecret !== undefined) {
      const credentialResponse = await handleDevelopmentModelCredentialRequest(request, {
        appRoot: options.appRoot,
        secret: devSecret,
      });
      if (credentialResponse !== undefined) return credentialResponse;
    }
    const snapshot = getChannelSnapshot();
    snapshot.to ??= createCrossChannelToFn(runtime, snapshot.crossChannelTargets);
    const pathname = new URL(request.url).pathname;
    const webhookPrefix = "/.well-known/workflow/v1/webhook/";
    if (pathname.startsWith(webhookPrefix)) {
      const token = decodeURIComponent(pathname.slice(webhookPrefix.length));
      const webhookResponse = await dispatchInProcessWebhook(token, request);
      if (webhookResponse !== undefined) return webhookResponse;
    }
    if (request.method === "GET" && pathname === EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH) {
      const revision = (await options.readRevision?.()) ?? (await liveAgent.revision());
      return Response.json({
        revision,
        ...(options.serverId !== undefined && { serverId: options.serverId }),
      });
    }
    if (
      request.method === "POST" &&
      pathname === `${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/rebuild`
    ) {
      if (!(await localDev()(request))) {
        return Response.json(
          { error: "Dev rebuild is only available to local development callers.", ok: false },
          { status: 403 },
        );
      }
      const revision =
        options.onReload !== undefined ? await options.onReload() : await liveAgent.revision();
      return Response.json({ ok: true, revision });
    }
    if (
      request.method === "POST" &&
      (pathname === `${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/suspend` ||
        pathname === `${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/resume`)
    ) {
      if (!(await localDev()(request))) {
        return Response.json(
          {
            error: "Dev suspend/resume is only available to local development callers.",
            ok: false,
          },
          { status: 403 },
        );
      }
      if (pathname.endsWith("/suspend")) {
        options.onSuspend?.();
      } else {
        await options.onResume?.();
      }
      const revision = await liveAgent.revision();
      return Response.json({ ok: true, revision });
    }
    if (request.method === "POST" && pathname === EVE_DEV_SESSION_ROUTE_PATH) {
      const localCaller = await localDev()(request);
      if (!localCaller) {
        return Response.json(
          {
            error: "Dev session creation is only available to local development callers.",
            ok: false,
          },
          { status: 403 },
        );
      }
      const eveChannel = snapshot.allChannels.eve!;
      const eveAuth = getEveChannelAuth(eveChannel);
      const authResult: EveAuthResult | Response =
        eveAuth === undefined ? localCaller : await routeAuth(request, eveAuth);
      if (authResult instanceof Response) return authResult;
      const auth = sessionAuthFromResult(authResult);
      const payload = await parseOptionalJsonRequest(request);
      if (payload instanceof Response) return payload;
      if (payload.stubs !== undefined && authResult.allowToolStubs !== true) {
        return Response.json(
          { error: "Tool stubbing is not permitted for this caller.", ok: false },
          { status: 403 },
        );
      }
      const unknownField = rejectUnknownFields(payload, ["history", "stubs"]);
      if (unknownField !== undefined) return unknownField;
      if (Array.isArray(payload.history) && payload.history.length > 500) {
        return Response.json(
          { error: "history exceeds the maximum of 500 messages.", ok: false },
          { status: 400 },
        );
      }
      if (payload.history !== undefined) {
        const violation = checkJsonBounds(payload.history, {
          maxBytes: 512 * 1024,
          maxDepth: 32,
          maxNodes: 20_000,
        });
        if (violation === "prototype") {
          return Response.json(
            { error: "history cannot contain prototype keys.", ok: false },
            { status: 400 },
          );
        }
        if (violation === "complexity") {
          return Response.json(
            { error: "history exceeds the nesting or complexity limit.", ok: false },
            { status: 400 },
          );
        }
        if (violation === "size") {
          return Response.json(
            { error: "history exceeds the maximum size of 512 KiB.", ok: false },
            { status: 400 },
          );
        }
      }
      let history: ReturnType<typeof validateSessionHistory>;
      try {
        history = validateSessionHistory(payload.history ?? []);
      } catch (error) {
        if (error instanceof InvalidSessionHistoryError) {
          return Response.json({ error: error.message, ok: false }, { status: 400 });
        }
        throw error;
      }
      let stubs: ReturnType<typeof parseToolStubs> | undefined;
      if (payload.stubs !== undefined) {
        try {
          stubs = parseToolStubs(payload.stubs);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error), ok: false },
            { status: 400 },
          );
        }
      }
      if (stubs instanceof Response) return stubs;
      const requestId = request.headers.get("x-vercel-id") ?? undefined;
      const delivery = createChannelDeliveryMetadata({
        channelKind: getChannelInstrumentationKind(eveChannel) ?? eveChannel.adapter.kind,
        channelName: "eve",
        requestId,
      });
      try {
        const handle = await runtime.createSession({
          adapter: eveChannel.adapter,
          audienceAuth: auth,
          auth,
          capabilities: { requestInput: true },
          channelName: "eve",
          delivery,
          input: { history },
          requestId,
          ...(stubs !== undefined && {
            toolStubs: { rules: stubs, token: crypto.randomUUID() },
          }),
        });
        return Response.json(
          { ok: true, sessionId: handle.sessionId },
          {
            headers: {
              "cache-control": "no-store",
              [EVE_SESSION_ID_HEADER]: handle.sessionId,
            },
            status: 202,
          },
        );
      } catch (error) {
        if (error instanceof InvalidToolStubTargetError) {
          return Response.json({ error: error.message, ok: false }, { status: 400 });
        }
        throw error;
      }
    }
    const connectionEventsMatch = /^\/eve\/v1\/connections\/([^/]+)\/events$/.exec(pathname);
    if (connectionEventsMatch !== null) {
      const connectionName = decodeURIComponent(connectionEventsMatch[1]!);
      const compiled = getAgent().compiled;
      if (compiled === undefined) {
        return new Response(null, { status: 404 });
      }
      const appRootForEvents =
        compiled.compiledArtifactsSource.kind === "disk" ||
        compiled.compiledArtifactsSource.kind === "memory"
          ? (compiled.compiledArtifactsSource.sandboxAppRoot ??
            compiled.compiledArtifactsSource.appRoot)
          : (options.appRoot ?? process.cwd());
      return await handleConnectionEventRequest(
        {
          artifactsConfig: createDevelopmentNitroArtifactsConfig({ appRoot: appRootForEvents }),
          bundle: compiled,
          connectionName,
        },
        request,
      );
    }
    const devSchedulePrefix = EVE_DEV_DISPATCH_SCHEDULE_ROUTE_PATTERN.replace(":scheduleId", "");
    if (request.method === "POST" && pathname.startsWith(devSchedulePrefix)) {
      if (!(await localDev()(request))) {
        return Response.json(
          {
            error: "Dev schedule dispatch is only available to local development callers.",
            ok: false,
          },
          { status: 403 },
        );
      }
      const scheduleId = decodeURIComponent(pathname.slice(devSchedulePrefix.length));
      const bundle = getAgent().compiled;
      if (bundle === undefined) {
        return Response.json(
          { error: "Compiled artifacts are not available.", ok: false },
          { status: 500 },
        );
      }
      const schedules = await loadResolvedCompiledSchedules({
        compiledArtifactsSource: bundle.compiledArtifactsSource,
      });
      const registrations = createScheduleRegistrations(schedules);
      const registration = registrations.find((candidate) => candidate.scheduleId === scheduleId);
      if (registration === undefined) {
        const available = registrations.map((c) => `"${c.scheduleId}"`).join(", ");
        const suffix =
          registrations.length === 0
            ? "No schedules are defined in this app."
            : `Available schedules: ${available}.`;
        return Response.json(
          { error: `Unknown schedule "${scheduleId}". ${suffix}`, ok: false },
          { status: 404 },
        );
      }
      const schedule = schedules.find((candidate) => candidate.name === scheduleId);
      if (schedule === undefined) {
        return Response.json(
          { error: `Unknown schedule "${scheduleId}".`, ok: false },
          { status: 404 },
        );
      }
      const dispatcher = new ScheduleDispatcher({
        channels: bundle.graph.root.channels,
        runtime,
      });
      const dispatchInput: {
        markdown?: string;
        run?: Awaited<ReturnType<typeof expectScheduleRun>>;
        scheduleId: string;
      } = { scheduleId: schedule.name };
      if (schedule.hasRun && schedule.sourceKind === "module") {
        const exportValue = await loadResolvedModuleExport({
          definition: {
            exportName: schedule.exportName,
            logicalPath: schedule.logicalPath,
            sourceId: schedule.sourceId,
          },
          kindLabel: "schedule",
          moduleMap: bundle.moduleMap,
          nodeId: undefined,
        });
        dispatchInput.run = expectScheduleRun(
          exportValue,
          schedule.logicalPath,
          schedule.exportName,
        );
      }
      if (schedule.markdown !== undefined) {
        dispatchInput.markdown = schedule.markdown;
      }
      const result = await dispatcher.trigger(dispatchInput);
      if (result.waitUntilTasks.length > 0) {
        await Promise.allSettled(result.waitUntilTasks);
      }
      return Response.json({
        scheduleId: schedule.name,
        sessionIds: result.sessions.map((session) => session.sessionId),
      });
    }
    if (request.method === "OPTIONS") {
      for (const preflight of snapshot.preflightRoutes) {
        if (matchRoutePath(preflight.urlPath, pathname) !== undefined) {
          return createCorsPreflightResponse(request, preflight.cors);
        }
      }
    }
    for (const mounted of snapshot.mountedRoutes) {
      const { adapter, channelName, route } = mounted;
      const methodMatches =
        (route.method as string) === "ALL" ||
        route.method === request.method ||
        (request.method === "HEAD" && route.method === "GET");
      if (!methodMatches) continue;
      const params = matchRoutePath(route.path, pathname);
      if (params === undefined) continue;
      const currentAgent = getAgent();
      const args = createChannelRouteArgs({
        adapter,
        agent: routeTools,
        agentInfo: async () => {
          const info = (await options.readAgentInfo?.()) ?? options.agentInfo;
          return info !== undefined
            ? Response.json(info)
            : Response.json({ error: "No inspection payload.", ok: false }, { status: 404 });
        },
        agentName: currentAgent.name ?? currentAgent.id,
        compiledArtifactsSource: () => {
          const source = getAgent().compiled?.compiledArtifactsSource;
          if (source === undefined) {
            throw new Error("Compiled artifacts are not available in in-process dev mode.");
          }
          return source;
        },
        ...(mounted.channel.catalog !== undefined && {
          subscriptionCatalog: mounted.channel.catalog,
        }),
        deliverySource: {
          channelKind: getChannelInstrumentationKind(mounted.channel) ?? adapter.kind,
          channelName,
          requestId: randomUUID(),
        },
        params,
        remoteAgentStreamHeaders: async (input) =>
          await resolveRemoteAgentStreamHeaders({
            ...input,
            subagentRegistry: liveAgent.roster({}).remote,
          }),
        requestIp,
        runtime,
        ...(routeTools.skillFiles !== undefined && { skillFiles: routeTools.skillFiles }),
        to: snapshot.to,
        turnPolicy: mounted.channel.turnPolicy,
        waitUntil: (task) => {
          void Promise.resolve(task).catch((error: unknown) =>
            logError(log, "in-process dev background task failed", error, { channelName }),
          );
        },
      });
      try {
        const response = await route.handler(request, args);
        return mounted.cors === undefined
          ? response
          : applyCorsToResponse(request, response, mounted.cors);
      } catch (error) {
        const commandError = sessionCommandErrorResponse(error);
        if (commandError !== undefined) {
          return mounted.cors === undefined
            ? commandError
            : applyCorsToResponse(request, commandError, mounted.cors);
        }
        const errorId = logError(log, "in-process dev route failed", error, { pathname });
        const errorResponse = Response.json(
          { error: "Channel handler failed.", errorId, ok: false },
          { status: 500 },
        );
        return mounted.cors === undefined
          ? errorResponse
          : applyCorsToResponse(request, errorResponse, mounted.cors);
      }
    }
    return Response.json({ error: "Not found.", ok: false }, { status: 404 });
  };

  return {
    port: address.port,
    runtime,
    url,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      if (previousDevSecret === undefined) {
        delete process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
      } else {
        process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] = previousDevSecret;
      }
      unregisterRuntime();
      unregisterSubscriptions();
      subscriptions.close();
      await runtime.dispose();
      release();
    },
  };
}

function resolveCorsOrigin(
  request: Request,
  cors: NormalizedChannelCorsOptions,
): { readonly origin?: string; readonly vary: boolean } {
  const requestOrigin = request.headers.get("origin");
  if (cors.origin === undefined || cors.origin === "*") {
    if (cors.credentials === true) {
      return requestOrigin === null ? { vary: true } : { origin: requestOrigin, vary: true };
    }
    return { origin: "*", vary: false };
  }
  if (cors.origin === "null") {
    return requestOrigin === "null" ? { origin: "null", vary: true } : { vary: true };
  }
  if (requestOrigin !== null && cors.origin.includes(requestOrigin)) {
    return { origin: requestOrigin, vary: true };
  }
  return { vary: true };
}

function appendVaryHeader(headers: Headers, value: string): void {
  const existing = headers.get("vary");
  if (existing === null) {
    headers.set("vary", value);
    return;
  }
  const parts = existing.split(",").map((part) => part.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) {
    headers.set("vary", `${existing}, ${value}`);
  }
}

function createCorsPreflightResponse(
  request: Request,
  cors: NormalizedChannelCorsOptions,
): Response {
  const headers = new Headers();
  const { origin, vary } = resolveCorsOrigin(request, cors);
  if (vary) appendVaryHeader(headers, "origin");
  if (origin !== undefined) {
    headers.set("access-control-allow-origin", origin);
    if (cors.credentials === true) {
      headers.set("access-control-allow-credentials", "true");
    }
  }
  headers.set(
    "access-control-allow-methods",
    cors.methods === undefined || cors.methods === "*" ? "*" : cors.methods.join(","),
  );
  if (cors.allowHeaders === undefined || cors.allowHeaders === "*") {
    const requestedHeaders = request.headers.get("access-control-request-headers");
    if (requestedHeaders !== null) {
      headers.set("access-control-allow-headers", requestedHeaders);
      appendVaryHeader(headers, "access-control-request-headers");
    } else {
      headers.set("access-control-allow-headers", "*");
    }
  } else {
    headers.set("access-control-allow-headers", cors.allowHeaders.join(","));
  }
  if (typeof cors.maxAge === "string") {
    headers.set("access-control-max-age", cors.maxAge);
  }
  return new Response(null, {
    headers,
    status: cors.preflight?.statusCode ?? 204,
  });
}

function applyCorsToResponse(
  request: Request,
  response: Response,
  cors: NormalizedChannelCorsOptions,
): Response {
  const headers = new Headers(response.headers);
  const { origin, vary } = resolveCorsOrigin(request, cors);
  if (vary) appendVaryHeader(headers, "origin");
  if (origin !== undefined) {
    headers.set("access-control-allow-origin", origin);
    if (cors.credentials === true) {
      headers.set("access-control-allow-credentials", "true");
    }
  }
  if (cors.exposeHeaders !== undefined) {
    headers.set(
      "access-control-expose-headers",
      cors.exposeHeaders === "*" ? "*" : cors.exposeHeaders.join(","),
    );
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function matchRoutePath(
  routePath: string,
  pathname: string,
): Readonly<Record<string, string>> | undefined {
  const patternParts = routePath.split("/").filter(Boolean);
  const pathParts = pathname.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i]!;
    if (expected.startsWith("*")) {
      const rest = pathParts.slice(i).map(decodeURIComponent).join("/");
      if (rest.length === 0) return undefined;
      params[expected.slice(1) || "*"] = rest;
      return params;
    }
    if (i >= pathParts.length) return undefined;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return patternParts.length === pathParts.length ? params : undefined;
}

async function serveNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (request: Request, requestIp: string | null) => Promise<Response>,
): Promise<void> {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
    const url = new URL(req.url ?? "/", origin);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }
    const method = req.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined;
    const init: RequestInit & { duplex?: "half" } = {
      headers,
      method,
      signal: controller.signal,
    };
    if (body !== undefined) {
      init.body = body;
      init.duplex = "half";
    }
    const requestIp = req.socket.remoteAddress ?? null;
    stampDevelopmentClientAddress(
      headers,
      req.socket.remoteAddress,
      process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
    );
    const response = await handle(new Request(url, init), requestIp);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") return;
      res.setHeader(key, value);
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    if (setCookies.length > 0) {
      res.setHeader("set-cookie", setCookies);
    }
    if (response.body === null) {
      res.end();
      return;
    }
    res.flushHeaders();
    const reader = response.body.getReader();
    let aborted = false;
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (controller.signal.aborted || res.destroyed) {
          aborted = true;
          break;
        }
        if (!res.write(next.value)) {
          await new Promise<void>((resolveDrain) => {
            const finish = () => {
              res.off("drain", finish);
              res.off("close", finish);
              res.off("error", finish);
              resolveDrain();
            };
            res.once("drain", finish);
            res.once("close", finish);
            res.once("error", finish);
          });
        }
      }
    } finally {
      if (aborted) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
      if (!res.writableEnded) res.end();
    }
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end("Internal Server Error");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
