import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";

import {
  H3,
  getRouterParams,
  handleCors,
  toNodeHandler,
  type CorsOptions,
  type H3Event,
} from "nitro/h3";

import type { CompiledChannel } from "#channel/compiled-channel.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import type { WebSocketRouteHooks } from "#channel/routes.js";
import { expectScheduleRun, ScheduleDispatcher } from "#channel/schedule.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { AgentInfoResult } from "#client/agent-info-types.js";
import type { eveChannel } from "#eve-channel/index.js";
import { registerInProcessRuntime, registerInProcessSubscriptions } from "#execution/hosts.js";
import { createInProcessRuntime, type InProcessRuntime } from "#execution/in-process/runtime.js";
import { passThroughBoundary } from "#execution/in-process/step-boundary.js";
import { createInProcessSubscriptionOwners } from "#execution/in-process/subscriptions.js";
import { dispatchInProcessWebhook } from "#execution/in-process/workflow-shim.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { handleDevelopmentModelCredentialRequest } from "#internal/model-auth/development-broker-server.js";
import { stampDevelopmentClientAddress } from "#internal/nitro/dev-client-address.js";
import { createDevelopmentNitroArtifactsConfig } from "#internal/nitro/host/artifacts-config.js";
import { createHostRouteTable } from "#internal/nitro/host/host-routes.js";
import {
  dispatchChannelRequest,
  dispatchChannelWebSocketRequest,
} from "#internal/nitro/routes/channel-dispatch.js";
import { handleConnectionEventRequest } from "#internal/nitro/routes/connection-events.js";
import { handleDevSessionCreateRequest } from "#internal/nitro/routes/dev-session-create.js";
import type { DevelopmentNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { localDev, routeAuth } from "#public/channels/auth.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import { loadResolvedCompiledSchedules } from "#runtime/schedules/resolve-schedule.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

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

interface CrosswsNodeAdapter {
  handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void | Promise<void>;
  closeAll?(code?: number, data?: string): void;
}

interface MountedRouterState {
  readonly agent: SessionAgent;
  readonly httpHandler: (req: IncomingMessage, res: ServerResponse) => unknown;
  readonly resolveWebSocket: (request: Request) => Promise<WebSocketRouteHooks>;
}

const localDevAuth = localDev();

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

async function ensureLocalDevRequest(
  request: Request,
  errorMessage: string,
): Promise<Response | undefined> {
  const result = await routeAuth(request, localDevAuth);
  if (result instanceof Response) {
    return Response.json({ error: errorMessage, ok: false }, { status: 403 });
  }
  return undefined;
}

async function createCrosswsNodeAdapter(
  resolveHooks: (request: Request) => Promise<WebSocketRouteHooks>,
): Promise<CrosswsNodeAdapter> {
  const localRequire = createRequire(import.meta.url);
  const nitroRequire = createRequire(localRequire.resolve("nitro"));
  const { default: nodeAdapter } = (await import(
    nitroRequire.resolve("crossws/adapters/node")
  )) as {
    default: (options: {
      resolve: (info: {
        readonly req?: Request;
        readonly url: string;
        readonly headers?: Record<string, string | string[] | undefined>;
      }) => Promise<WebSocketRouteHooks>;
    }) => CrosswsNodeAdapter;
  };
  return nodeAdapter({
    async resolve(info) {
      if (info.req instanceof Request) return await resolveHooks(info.req);
      const headers = new Headers();
      for (const [name, value] of Object.entries(info.headers ?? {})) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      return await resolveHooks(new Request(info.url, { headers }));
    },
  });
}

export async function startInProcessHttpServer(
  options: InProcessHttpServerOptions,
): Promise<InProcessHttpServerHandle> {
  const { agent, host = "127.0.0.1", port = 0 } = options;
  const getAgent = options.getAgent ?? (() => agent);
  const previousDevSecret = process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
  if (!previousDevSecret) {
    process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] = randomUUID();
  }
  const restoreDevSecret = () => {
    if (previousDevSecret === undefined) {
      delete process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
    } else {
      process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] = previousDevSecret;
    }
  };

  let release: (() => void) | undefined;
  let runtime: InProcessRuntime | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let unregisterSubscriptions: (() => void) | undefined;
  let subscriptions: ReturnType<typeof createInProcessSubscriptionOwners> | undefined;
  let server: Server | undefined;
  let wsAdapterPromise: Promise<CrosswsNodeAdapter> | undefined;
  let wsAdapter: CrosswsNodeAdapter | undefined;

  try {
    server = options.server ?? createServer();
    if (options.server === undefined) {
      await new Promise<void>((resolveListen, rejectListen) => {
        server!.once("error", rejectListen);
        server!.listen(port, host, () => {
          server!.off("error", rejectListen);
          resolveListen();
        });
      });
    }

    const address = server.address() as AddressInfo;
    const urlHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const url = `http://${urlHost}:${address.port}`;

    release = agent.reference.kind === "runtime" ? holdSessionAgent(agent) : () => {};
    runtime = createInProcessRuntime(
      { agent },
      { callbackBaseUrl: url, stepBoundary: passThroughBoundary },
    );
    unregisterRuntime = registerInProcessRuntime(runtime);
    subscriptions = createInProcessSubscriptionOwners({ runtime });
    unregisterSubscriptions = registerInProcessSubscriptions(subscriptions.owners);

    const resolveAppRoot = (): string => {
      const compiled = getAgent().compiled;
      return (
        options.appRoot ??
        (compiled?.compiledArtifactsSource.kind === "disk" ||
        compiled?.compiledArtifactsSource.kind === "memory"
          ? (compiled.compiledArtifactsSource.sandboxAppRoot ??
            compiled.compiledArtifactsSource.appRoot)
          : process.cwd())
      );
    };

    const resolveArtifactsConfig = (): DevelopmentNitroArtifactsConfig => ({
      ...createDevelopmentNitroArtifactsConfig({ appRoot: resolveAppRoot() }),
      inProcess: {
        getAgent,
        runtime: runtime!,
      },
    });

    const dispatchInProcessSchedule = async (scheduleId: string): Promise<Response> => {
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
      const registration = registrations.find((entry) => entry.scheduleId === scheduleId);
      if (registration === undefined) {
        const availableScheduleIds = registrations.map((entry) => entry.scheduleId);
        const suffix =
          availableScheduleIds.length === 0
            ? "No schedules are defined in this app."
            : `Available schedules: ${availableScheduleIds.map((id) => `"${id}"`).join(", ")}.`;
        return Response.json(
          { availableScheduleIds, error: `Unknown schedule "${scheduleId}". ${suffix}` },
          { status: 404 },
        );
      }
      const schedule = schedules.find((entry) => entry.name === scheduleId);
      if (schedule === undefined) {
        return Response.json({ error: `Unknown schedule "${scheduleId}".` }, { status: 404 });
      }
      const dispatcher = new ScheduleDispatcher({
        channels: bundle.graph.root.channels,
        runtime: runtime!,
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
        sessionIds: result.sessions.map((entry) => entry.sessionId),
      });
    };

    let mountedState: MountedRouterState | undefined;
    let buildingState: Promise<MountedRouterState> | undefined;

    const buildRouterState = async (currentAgent: SessionAgent): Promise<MountedRouterState> => {
      const compiled = currentAgent.compiled;
      if (compiled === undefined) {
        throw new Error("In-process HTTP server requires a compiled agent bundle.");
      }
      const manifest =
        compiled.compiledArtifactsSource.kind === "memory"
          ? compiled.compiledArtifactsSource.manifest
          : await loadCompiledManifest({
              compiledArtifactsSource: compiled.compiledArtifactsSource,
            });
      const artifactsConfig = resolveArtifactsConfig();
      const routeTable = createHostRouteTable({
        manifest,
        mode: "development",
        scheduleRegistrations: [],
        vercel: false,
      });

      const httpApp = new H3();
      const wsApp = new H3();
      let resolvedWsHooks: WebSocketRouteHooks | undefined;

      httpApp.use(async (event) => {
        const devSecret = process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
        if (options.appRoot !== undefined && devSecret !== undefined) {
          const credentialResponse = await handleDevelopmentModelCredentialRequest(event.req, {
            appRoot: options.appRoot,
            secret: devSecret,
          });
          if (credentialResponse !== undefined) return credentialResponse;
        }
        return undefined;
      });

      httpApp.all("/.well-known/workflow/v1/webhook/:token", async (event) => {
        const { token } = getRouterParams(event, { decode: true });
        if (typeof token === "string") {
          const response = await dispatchInProcessWebhook(token, event.req);
          if (response !== undefined) return response;
        }
        return Response.json({ error: "Not found.", ok: false }, { status: 404 });
      });

      httpApp.get(EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH, async () => {
        const revision = (await options.readRevision?.()) ?? (await getAgent().revision());
        return Response.json({
          revision,
          ...(options.serverId !== undefined && { serverId: options.serverId }),
        });
      });

      httpApp.post(`${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/rebuild`, async (event) => {
        const denied = await ensureLocalDevRequest(
          event.req,
          "Runtime artifact rebuild is only available to local development callers.",
        );
        if (denied !== undefined) return denied;
        const revision =
          options.onReload === undefined ? await getAgent().revision() : await options.onReload();
        return Response.json({ ok: true, revision });
      });

      httpApp.post(`${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/suspend`, async (event) => {
        const denied = await ensureLocalDevRequest(
          event.req,
          "Runtime artifact control is only available to local development callers.",
        );
        if (denied !== undefined) return denied;
        options.onSuspend?.();
        return Response.json({ ok: true, revision: await getAgent().revision() });
      });

      httpApp.post(`${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}/resume`, async (event) => {
        const denied = await ensureLocalDevRequest(
          event.req,
          "Runtime artifact control is only available to local development callers.",
        );
        if (denied !== undefined) return denied;
        await options.onResume?.();
        return Response.json({ ok: true, revision: await getAgent().revision() });
      });

      for (const route of routeTable.routes) {
        if (route.kind === "channel") {
          const routeKey = `${route.method.toUpperCase()} ${route.path}`;
          if (route.method === "WEBSOCKET") {
            wsApp.get(route.path, async (event) => {
              resolvedWsHooks = await dispatchChannelWebSocketRequest(
                event,
                routeKey,
                artifactsConfig,
              );
              return new Response(null, { status: 204 });
            });
            continue;
          }
          const corsOptions = route.cors === undefined ? undefined : toH3CorsOptions(route.cors);
          const handler = async (event: H3Event) => {
            if (corsOptions !== undefined) {
              const corsResponse = handleCors(event, corsOptions);
              if (corsResponse !== false) return corsResponse;
            }
            if (
              route.allow !== undefined &&
              event.req.method === "HEAD" &&
              !route.allow.includes("HEAD")
            ) {
              return new Response(null, {
                headers: { Allow: route.allow.join(", ") },
                status: 405,
              });
            }
            return await dispatchChannelRequest(event, routeKey, artifactsConfig);
          };
          httpApp.on(route.method, route.path, handler);
          continue;
        }
        if (route.kind === "channel-preflight") {
          const corsOptions = toH3CorsOptions(route.cors);
          httpApp.on("OPTIONS", route.path, (event) => {
            const corsResponse = handleCors(event, corsOptions);
            return corsResponse !== false ? corsResponse : new Response(null, { status: 204 });
          });
          continue;
        }
        if (route.kind === "connection-event") {
          httpApp.post(route.path, async (event) => {
            return await handleConnectionEventRequest(
              {
                artifactsConfig,
                bundle: getAgent().compiled,
                connectionName: route.connectionName,
              },
              event.req,
            );
          });
          continue;
        }
        if (route.kind === "development-session") {
          httpApp.post(route.path, async (event) => {
            return await handleDevSessionCreateRequest(artifactsConfig, event.req);
          });
          continue;
        }
        if (route.kind === "development-schedule") {
          httpApp.post(route.path, async (event) => {
            const denied = await ensureLocalDevRequest(
              event.req,
              "Dev schedule dispatch is only available to local development callers.",
            );
            if (denied !== undefined) return denied;
            const { scheduleId } = getRouterParams(event, { decode: true });
            if (typeof scheduleId !== "string" || scheduleId.length === 0) {
              return Response.json({ error: "Missing schedule id." }, { status: 400 });
            }
            return await dispatchInProcessSchedule(scheduleId);
          });
        }
      }

      return {
        agent: currentAgent,
        httpHandler: toNodeHandler(httpApp),
        async resolveWebSocket(request) {
          resolvedWsHooks = undefined;
          await wsApp.fetch(request);
          return (
            resolvedWsHooks ?? {
              upgrade() {
                throw Response.json(
                  { error: "No matching websocket channel for this request.", ok: false },
                  { status: 404 },
                );
              },
            }
          );
        },
      };
    };

    const getMountedState = async (): Promise<MountedRouterState> => {
      const currentAgent = getAgent();
      if (mountedState !== undefined && mountedState.agent === currentAgent) {
        return mountedState;
      }
      if (buildingState !== undefined) {
        const built = await buildingState;
        if (built.agent === currentAgent) return built;
      }
      const next = buildRouterState(currentAgent);
      buildingState = next;
      try {
        mountedState = await next;
        return mountedState;
      } finally {
        if (buildingState === next) buildingState = undefined;
      }
    };

    mountedState = await buildRouterState(getAgent());

    const handleHttpRequest = (req: IncomingMessage, res: ServerResponse) => {
      stampDevelopmentClientAddress(
        req.headers,
        req.socket.remoteAddress,
        process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
      );
      void getMountedState()
        .then((state) => state.httpHandler(req, res))
        .catch(() => {
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: "Internal server error.", ok: false }));
          }
        });
    };

    const handleUpgrade = (req: IncomingMessage, socket: Socket, head: Buffer) => {
      stampDevelopmentClientAddress(
        req.headers,
        req.socket.remoteAddress,
        process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
      );
      wsAdapterPromise ??= createCrosswsNodeAdapter(async (request) => {
        const state = await getMountedState();
        return await state.resolveWebSocket(request);
      }).then((adapter) => {
        wsAdapter = adapter;
        return adapter;
      });
      void wsAdapterPromise
        .then((adapter) => adapter.handleUpgrade(req, socket, head))
        .catch(() => {
          socket.destroy();
        });
    };

    server.on("request", handleHttpRequest);
    server.on("upgrade", handleUpgrade);

    return {
      port: address.port,
      runtime,
      url,
      async close() {
        restoreDevSecret();
        wsAdapter?.closeAll?.();
        unregisterSubscriptions?.();
        subscriptions?.close();
        unregisterRuntime?.();
        await new Promise<void>((resolveClose) => {
          server!.closeAllConnections?.();
          server!.close(() => resolveClose());
        });
        await runtime!.dispose();
        release?.();
      },
    };
  } catch (error) {
    restoreDevSecret();
    unregisterSubscriptions?.();
    subscriptions?.close();
    unregisterRuntime?.();
    await runtime?.dispose().catch(() => {});
    release?.();
    if (server !== undefined && options.server === undefined) {
      await new Promise<void>((resolveClose) => {
        server!.closeAllConnections?.();
        server!.close(() => resolveClose());
      });
    }
    throw error;
  }
}
