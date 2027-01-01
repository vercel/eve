import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import { pathToFileURL } from "node:url";

import { H3, getRouterParams, toNodeHandler, type H3Event } from "nitro/h3";

import type { WebSocketRouteHooks } from "#channel/routes.js";
import type { Runtime } from "#channel/types.js";
import type { LocalRuntime } from "#hosts/local/runtime.js";
import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { DEVELOPMENT_MODEL_CREDENTIAL_ROUTE } from "#models/auth/development-broker-protocol.js";
import {
  markEveDevHttpServer,
  resolveDevelopmentClientAddress,
  stampDevelopmentClientAddress,
} from "#internal/http/dev-client-address.js";
import {
  createCompiledChannelRoutePlan,
  normalizeRoutePattern,
} from "#compiler/channel-route-plan.js";
import { createHostRouteTable } from "#internal/nitro/host/host-routes.js";
import type { DevelopmentNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import {
  EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH,
  WORKFLOW_WEBHOOK_ROUTE_PATTERN,
} from "#protocol/routes.js";
import { localDev, routeAuth } from "#channel/auth/definitions.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";

export interface InProcessHttpServerOptions {
  readonly agent: SessionAgent;
  readonly appRoot?: string;
  readonly attachRequestListener?: boolean;
  readonly getAgent?: () => SessionAgent;
  readonly host?: string;
  readonly onReload?: () => Promise<string>;
  readonly onSuspend?: () => void;
  readonly onResume?: () => Promise<void>;
  readonly port?: number;
  readonly readRevision?: () => Promise<string>;
  readonly runtime?: Runtime;
  readonly server?: Server;
  readonly serverId?: string;
}

export interface InProcessHttpServerHandle {
  readonly port: number;
  readonly runtime: Runtime;
  readonly url: string;
  handleRequest(req: IncomingMessage, res: ServerResponse): void;
  handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void;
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
    pathToFileURL(nitroRequire.resolve("crossws/adapters/node")).href
  )) as {
    default: (options: {
      resolve: (info: {
        readonly req?: Request;
        readonly url: string;
        readonly headers?: Headers | Record<string, string | string[] | undefined>;
      }) => Promise<WebSocketRouteHooks>;
    }) => CrosswsNodeAdapter;
  };
  return nodeAdapter({
    async resolve(info) {
      if (info.req instanceof Request) return await resolveHooks(info.req);
      let headers: Headers;
      if (info.headers instanceof Headers) {
        headers = new Headers(info.headers);
      } else {
        headers = new Headers();
        for (const [name, value] of Object.entries(info.headers ?? {})) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(name, item);
          } else if (value !== undefined) {
            headers.set(name, value);
          }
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

  let release: (() => void) | undefined;
  let runtime: Runtime | undefined = options.runtime;
  let ownedRuntime: LocalRuntime | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let unregisterSubscriptions: (() => void) | undefined;
  let subscriptions: { close(): void } | undefined;
  let server: Server | undefined;
  let wsAdapterPromise: Promise<CrosswsNodeAdapter> | undefined;
  let wsAdapter: CrosswsNodeAdapter | undefined;

  const cleanup = async (closeServer: boolean): Promise<void> => {
    if (previousDevSecret === undefined) {
      delete process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
    } else {
      process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV] = previousDevSecret;
    }
    wsAdapter?.closeAll?.();
    if (closeServer && server !== undefined) {
      await new Promise<void>((resolveClose) => {
        server!.closeAllConnections?.();
        server!.close(() => resolveClose());
      });
    }
    await ownedRuntime?.dispose().catch(() => {});
    unregisterSubscriptions?.();
    subscriptions?.close();
    unregisterRuntime?.();
    release?.();
  };

  try {
    server = options.server ?? createServer();
    markEveDevHttpServer(server);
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

    const liveAgent = new Proxy(agent, {
      get(_target, prop, receiver) {
        const current = getAgent();
        const value = Reflect.get(current, prop, receiver);
        return typeof value === "function" ? value.bind(current) : value;
      },
      getOwnPropertyDescriptor(_target, prop) {
        return Reflect.getOwnPropertyDescriptor(getAgent(), prop);
      },
      has(_target, prop) {
        return Reflect.has(getAgent(), prop);
      },
      ownKeys() {
        return Reflect.ownKeys(getAgent());
      },
    });
    release = agent.reference.kind === "runtime" ? holdSessionAgent(agent) : () => {};
    if (runtime === undefined) {
      const [
        { registerInProcessRuntime, registerInProcessSubscriptions },
        { createLocalRuntime },
        { createInProcessSubscriptionOwners },
      ] = await Promise.all([
        import("#execution/hosts.js"),
        import("#hosts/local/runtime.js"),
        import("#hosts/local/subscriptions.js"),
      ]);
      ownedRuntime = createLocalRuntime({ agent: liveAgent }, { callbackBaseUrl: url });
      runtime = ownedRuntime;
      unregisterRuntime = registerInProcessRuntime(ownedRuntime);
      const subs = createInProcessSubscriptionOwners();
      subscriptions = subs;
      unregisterSubscriptions = registerInProcessSubscriptions(subs.owners);
    }

    const resolveAppRoot = (): string => {
      const agent = getAgent();
      if (options.appRoot !== undefined) return options.appRoot;
      if (agent.appRoot !== undefined) return agent.appRoot;
      const source = agent.source;
      return source?.kind === "disk" || source?.kind === "memory"
        ? (source.sandboxAppRoot ?? source.appRoot)
        : process.cwd();
    };

    const resolveArtifactsConfig = (): DevelopmentNitroArtifactsConfig => ({
      appRoot: resolveAppRoot(),
      inProcess: {
        getAgent,
        runtime: runtime!,
      },
      kind: "development",
    });

    let mountedState: MountedRouterState | undefined;
    let buildingState: Promise<MountedRouterState> | undefined;

    const buildRouterState = async (currentAgent: SessionAgent): Promise<MountedRouterState> => {
      if (currentAgent.config === undefined) {
        throw new Error("In-process HTTP server requires an AgentConfig.");
      }
      const source = currentAgent.source;
      const hostMetadata =
        currentAgent.hostMetadata ??
        (source !== undefined
          ? await (
              await import("#execution/session/runtime-artifacts-source.js")
            ).loadHostMetadata({ compiledArtifactsSource: source })
          : undefined);
      const rootNodeMeta = hostMetadata?.nodes[ROOT_COMPILED_AGENT_NODE_ID];
      const channelRoutes =
        rootNodeMeta?.channelRoutes ??
        createCompiledChannelRoutePlan({
          channels: (
            await (
              await import("#compiler/default-channels.js")
            ).resolveInProcessHttpChannels(currentAgent)
          ).map((ch) => ({
            ...(ch.adapter?.kind !== undefined && { adapterKind: ch.adapter.kind }),
            ...(ch.cors !== undefined && { cors: ch.cors }),
            exportName: ch.exportName ?? "default",
            kind: "channel" as const,
            ...(ch.manifest !== undefined && { manifest: ch.manifest }),
            logicalPath: ch.logicalPath,
            method: ch.method,
            name: ch.name,
            sourceId: ch.sourceId,
            sourceKind: "module" as const,
            urlPath: ch.urlPath,
          })),
          nodeId: ROOT_COMPILED_AGENT_NODE_ID,
        });
      const artifactsConfig = resolveArtifactsConfig();
      const routeTable = createHostRouteTable({
        agentConfig: currentAgent.config,
        channelRoutes,
        mode: "development",
        scheduleRegistrations: [],
        vercel: false,
      });

      const httpApp = new H3();
      const wsApp = new H3();
      const resolvedWsHooks = new WeakMap<Request, WebSocketRouteHooks>();

      httpApp.use(async (event) => {
        const devSecret = process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV];
        if (
          options.appRoot !== undefined &&
          devSecret !== undefined &&
          new URL(event.req.url).pathname === DEVELOPMENT_MODEL_CREDENTIAL_ROUTE
        ) {
          const { handleDevelopmentModelCredentialRequest } =
            await import("#models/auth/development-broker-server.js");
          const credentialResponse = await handleDevelopmentModelCredentialRequest(event.req, {
            appRoot: options.appRoot,
            secret: devSecret,
          });
          if (credentialResponse !== undefined) return credentialResponse;
        }
        return undefined;
      });

      httpApp.all(WORKFLOW_WEBHOOK_ROUTE_PATTERN, async (event) => {
        const { token } = getRouterParams(event, { decode: true });
        if (typeof token === "string") {
          const { dispatchInProcessWebhook } = await import("#hosts/local/workflow-shim.js");
          const response = await dispatchInProcessWebhook(token, event.req);
          if (response !== undefined) return response;
        }
        return Response.json({ error: "Not found.", ok: false }, { status: 404 });
      });

      httpApp.get(EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH, async (event) => {
        const denied = await ensureLocalDevRequest(
          event.req,
          "Runtime artifact inspection is only available to local development callers.",
        );
        if (denied !== undefined) return denied;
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
              const { dispatchChannelWebSocketRequest } =
                await import("#internal/nitro/routes/channel-dispatch.js");
              resolvedWsHooks.set(
                event.req,
                await dispatchChannelWebSocketRequest(event, routeKey, artifactsConfig),
              );
              return new Response(null, { status: 204 });
            });
            continue;
          }
          httpApp.on(route.method, route.path, async (event: H3Event) => {
            if (route.method === "GET" && event.req.method === "HEAD") {
              const pattern = normalizeRoutePattern(route.path);
              const allow = [
                ...new Set(
                  routeTable.routes
                    .filter(
                      (candidate) =>
                        candidate.method !== "WEBSOCKET" &&
                        candidate.method !== "ALL" &&
                        normalizeRoutePattern(candidate.path) === pattern,
                    )
                    .map((candidate) => candidate.method),
                ),
              ];
              return new Response(null, {
                headers: { Allow: allow.join(", ") },
                status: 405,
              });
            }
            const { dispatchChannelRequest } =
              await import("#internal/nitro/routes/channel-dispatch.js");
            return await dispatchChannelRequest(event, routeKey, artifactsConfig);
          });
          continue;
        }
        if (route.kind === "channel-preflight") {
          httpApp.on("OPTIONS", route.path, async (event) => {
            const { dispatchChannelPreflightRequest } =
              await import("#internal/nitro/routes/channel-dispatch.js");
            return await dispatchChannelPreflightRequest(event, route.path, artifactsConfig);
          });
          continue;
        }
        if (route.kind === "connection-event") {
          httpApp.post(route.path, async (event) => {
            const { handleConnectionEventRequest } =
              await import("#internal/nitro/routes/connection-events.js");
            return await handleConnectionEventRequest(
              { artifactsConfig, connectionName: route.connectionName },
              event.req,
            );
          });
          continue;
        }
        if (route.kind === "development-session") {
          httpApp.post(route.path, async (event) => {
            const { handleDevSessionCreateRequest } =
              await import("#internal/nitro/routes/dev-session-create.js");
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
            const { handleDevScheduleDispatchRequest } =
              await import("#internal/nitro/routes/dev-schedule-dispatch.js");
            return await handleDevScheduleDispatchRequest(artifactsConfig, event.req);
          });
        }
      }

      return {
        agent: currentAgent,
        httpHandler: toNodeHandler(httpApp),
        async resolveWebSocket(request) {
          await wsApp.fetch(request);
          return (
            resolvedWsHooks.get(request) ?? {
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

    const stampClientAddress = (req: IncomingMessage): void => {
      stampDevelopmentClientAddress(
        req.headers,
        resolveDevelopmentClientAddress(req.headers, req.socket.remoteAddress),
        process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
      );
    };

    const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
      stampClientAddress(req);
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
      stampClientAddress(req);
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

    if (options.attachRequestListener !== false) {
      server.on("request", handleRequest);
      server.on("upgrade", handleUpgrade);
    }

    return {
      handleRequest,
      handleUpgrade,
      port: address.port,
      runtime,
      url,
      close: () => cleanup(true),
    };
  } catch (error) {
    await cleanup(options.server === undefined);
    throw error;
  }
}
