import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";

import { Cron } from "croner";
import { H3, type H3Event } from "h3";
import { toNodeHandler } from "srvx/node";

import type { WebSocketRouteHooks } from "#channel/routes.js";
import { installBundledSkillFiles } from "#channel/skill-files.js";
import { normalizeRoutePattern } from "#compiler/channel-route-plan.js";
import { EVE_SCHEDULES_DISABLED_ENV } from "#schedules/internal/disabled.js";
import {
  createNodeWebSocketServer,
  type NodeWebSocketServer,
} from "#services/http/websocket-server.js";

const VERCEL_REQUEST_CONTEXT_SYMBOL = Symbol.for("@vercel/request-context");

export interface DirectHttpRoute {
  readonly head?: boolean;
  readonly method: string;
  readonly path: string;
  readonly handler: (event: H3Event) => Promise<Response> | Response;
}

export interface DirectWebSocketRoute {
  readonly path: string;
  readonly handler: (event: H3Event) => Promise<WebSocketRouteHooks> | WebSocketRouteHooks;
}

export interface DirectFetchContext {
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface DirectRouter {
  fetch(request: Request, context?: DirectFetchContext): Promise<Response>;
  resolveWebSocket(request: Request, context?: DirectFetchContext): Promise<WebSocketRouteHooks>;
}

function attachRequestContext(request: Request, context?: DirectFetchContext): void {
  const req = request as Request & {
    ip?: string;
    waitUntil?: (promise: Promise<unknown>) => void;
  };
  if (!("ip" in req)) {
    let cachedIp: string | undefined;
    Object.defineProperty(req, "ip", {
      configurable: true,
      get() {
        if (cachedIp === undefined) {
          cachedIp = req.headers.get("x-forwarded-for")?.split(",").shift()?.trim() ?? "";
        }
        return cachedIp || undefined;
      },
    });
  }
  if (req.waitUntil === undefined) {
    const reader = (
      globalThis as Record<
        symbol,
        { readonly get?: () => { readonly waitUntil?: (promise: Promise<unknown>) => void } }
      >
    )[VERCEL_REQUEST_CONTEXT_SYMBOL];
    const waitUntilImpl = context?.waitUntil ?? reader?.get?.()?.waitUntil;
    req.waitUntil = (promise) => {
      if (waitUntilImpl !== undefined) {
        waitUntilImpl(promise);
      } else {
        void Promise.resolve(promise).catch(() => undefined);
      }
    };
  }
}

export function createDirectRouter(input: {
  readonly httpRoutes: readonly DirectHttpRoute[];
  readonly wsRoutes: readonly DirectWebSocketRoute[];
}): DirectRouter {
  const httpApp = new H3();
  const wsApp = new H3();
  const resolvedWsHooks = new WeakMap<Request, WebSocketRouteHooks>();

  for (const route of input.httpRoutes) {
    const method = route.method.toUpperCase();
    if (method === "ALL") {
      httpApp.all(route.path, route.handler);
      continue;
    }
    if (method === "GET" && route.head === false) {
      const pattern = normalizeRoutePattern(route.path);
      const allow = [
        ...new Set(
          input.httpRoutes
            .filter(
              (candidate) =>
                candidate.method.toUpperCase() !== "ALL" &&
                normalizeRoutePattern(candidate.path) === pattern,
            )
            .map((candidate) => candidate.method.toUpperCase()),
        ),
      ].join(", ");
      httpApp.on("GET", route.path, (event) => {
        if (event.req.method === "HEAD") {
          return new Response(null, { headers: { Allow: allow }, status: 405 });
        }
        return route.handler(event);
      });
      continue;
    }
    httpApp.on(method as Parameters<H3["on"]>[0], route.path, route.handler);
  }

  for (const route of input.wsRoutes) {
    wsApp.get(route.path, async (event) => {
      resolvedWsHooks.set(event.req, await route.handler(event));
      return new Response(null, { status: 204 });
    });
  }

  return {
    async fetch(request, context) {
      attachRequestContext(request, context);
      if (
        input.wsRoutes.length > 0 &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        await wsApp.fetch(request);
        const hooks = resolvedWsHooks.get(request);
        if (hooks !== undefined) {
          if (hooks.upgrade !== undefined) {
            try {
              const upgradeResult = await hooks.upgrade(request);
              if (upgradeResult instanceof Response) return upgradeResult;
            } catch (error) {
              if (error instanceof Response) return error;
              throw error;
            }
          }
          return new Response("Upgrade Required", {
            headers: { upgrade: "websocket" },
            status: 426,
          });
        }
      }
      return await httpApp.fetch(request);
    },

    async resolveWebSocket(request, context) {
      attachRequestContext(request, context);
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
}

export const DIRECT_SKILL_FILES_DIR = "_eve-skills";

export function installDirectSkillFiles(serverDir: string): void {
  const skillsDir = join(serverDir, DIRECT_SKILL_FILES_DIR);
  const indexPath = join(skillsDir, "index.json");
  if (!existsSync(indexPath)) return;
  const index = readFileSync(indexPath, "utf8");
  installBundledSkillFiles({
    index,
    read: async (sha256) => await readFile(join(skillsDir, "files", sha256)),
  });
}

const VERCEL_SCHEDULE_EVENT_TYPE = "com.vercel.schedule.v1beta";
const VERCEL_SCHEDULE_REQUIRED_HEADERS = [
  "ce-source",
  "ce-id",
  "ce-vssscheduleid",
  "ce-vssschedulename",
  "ce-vssnamespace",
  "ce-vssscheduledat",
  "ce-vssschedulesource",
  "ce-vssexpression",
] as const;

export interface DirectTaskModule {
  readonly meta?: { readonly description?: string };
  run(event: {
    readonly payload: Record<string, unknown>;
    readonly context?: { readonly waitUntil?: (promise: Promise<unknown>) => void };
  }): Promise<unknown>;
}

export interface DirectApp {
  readonly ready: Promise<void>;
  markReady(): void;
  onShutdown(handler: () => unknown): void;
  onClose(handler: () => unknown): void;
  runShutdown(): Promise<void>;
  runClose(): Promise<void>;
  registerTask(name: string, loader: () => Promise<DirectTaskModule>): void;
  runTask(
    name: string,
    options?: {
      readonly payload?: Record<string, unknown>;
      readonly context?: { readonly waitUntil?: (promise: Promise<unknown>) => void };
    },
  ): Promise<unknown>;
}

export function createDirectApp(): DirectApp {
  const shutdownHandlers: Array<() => unknown> = [];
  const closeHandlers: Array<() => unknown> = [];
  const taskLoaders = new Map<string, () => Promise<DirectTaskModule>>();
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const runHandlers = async (name: "shutdown" | "close", handlers: Array<() => unknown>) => {
    for (const handler of handlers.slice()) {
      try {
        await handler();
      } catch (error) {
        console.error(`[eve] ${name} hook failed:`, error);
      }
    }
  };

  return {
    ready,
    markReady() {
      resolveReady();
    },
    onShutdown(handler) {
      shutdownHandlers.push(handler);
    },
    onClose(handler) {
      closeHandlers.push(handler);
    },
    async runShutdown() {
      await runHandlers("shutdown", shutdownHandlers);
    },
    async runClose() {
      await runHandlers("close", closeHandlers);
    },
    registerTask(name, loader) {
      taskLoaders.set(name, loader);
    },
    async runTask(name, options) {
      const loader = taskLoaders.get(name);
      if (loader === undefined) {
        throw new Error(`No task registered as "${name}".`);
      }
      const mod = await loader();
      return await mod.run({
        payload: options?.payload ?? {},
        context: options?.context,
      });
    },
  };
}

export async function handleVercelScheduleRequest(
  request: Request,
  context: DirectFetchContext | undefined,
  app: DirectApp,
  scheduledTaskNames: ReadonlySet<string>,
): Promise<Response> {
  const { headers } = request;
  if (
    headers.get("ce-specversion") !== "1.0" ||
    headers.get("ce-type") !== VERCEL_SCHEDULE_EVENT_TYPE
  ) {
    return Response.json({ error: "Not a Vercel Schedules dispatch", ok: false }, { status: 400 });
  }
  const missing = VERCEL_SCHEDULE_REQUIRED_HEADERS.filter((name) => !headers.get(name));
  if (missing.length > 0) {
    return Response.json(
      { error: `Missing schedule dispatch headers: ${missing.join(", ")}`, ok: false },
      { status: 400 },
    );
  }
  const name = headers.get("ce-vssschedulename") ?? "";
  if (!scheduledTaskNames.has(name)) {
    return Response.json(
      { error: `No task is scheduled as \`${name}\``, ok: false },
      { status: 404 },
    );
  }
  await app.runTask(name, {
    payload: { scheduledTime: Date.now() },
    context: { waitUntil: context?.waitUntil },
  });
  return Response.json({ success: true });
}

export interface DirectScheduleDescriptor {
  readonly cron: string;
  readonly nitroTaskName: string;
  readonly timezone?: string;
}

export function installDirectSchedules(
  app: DirectApp,
  schedules: readonly DirectScheduleDescriptor[],
): void {
  if (schedules.length === 0) return;
  if (process.env.TEST || process.env[EVE_SCHEDULES_DISABLED_ENV] === "1") return;
  const jobs: Cron[] = [];
  let closed = false;
  const stop = () => {
    closed = true;
    for (const job of jobs.splice(0)) job.stop();
  };
  app.onShutdown(stop);
  app.onClose(stop);
  try {
    for (const schedule of schedules) {
      jobs.push(
        new Cron(
          schedule.cron,
          {
            ...(schedule.timezone !== undefined && { timezone: schedule.timezone }),
            unref: true,
          },
          async () => {
            try {
              await app.ready;
              if (closed) return;
              await app.runTask(schedule.nitroTaskName, {
                payload: { scheduledTime: Date.now() },
              });
            } catch (error) {
              console.error(
                `Error while running scheduled task "${schedule.nitroTaskName}"`,
                error,
              );
            }
          },
        ),
      );
    }
  } catch (error) {
    stop();
    throw error;
  }
}

export interface DirectNodeMiddleware {
  readonly middleware: (incoming: IncomingMessage, res: ServerResponse) => void;
  readonly handleUpgrade?: (incoming: IncomingMessage, socket: Socket, head: Buffer) => void;
}

function createDirectNodeRequestHandler(
  router: DirectRouter,
  fetchContext?: DirectFetchContext,
): (incoming: IncomingMessage, res: ServerResponse) => void {
  const nodeHandler = toNodeHandler((request) => router.fetch(request, fetchContext));
  return (incoming: IncomingMessage, res: ServerResponse) => {
    const method = incoming.method?.toUpperCase();
    const hostHeader = incoming.headers.host;
    if (method === "TRACE" || (hostHeader !== undefined && !URL.canParse(`http://${hostHeader}`))) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Bad request.", ok: false }));
      return;
    }
    void Promise.resolve(nodeHandler(incoming, res)).catch((error) => {
      console.error("[eve] Unhandled request error:", error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error.", ok: false }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  };
}

export function createDirectNodeMiddleware(
  app: DirectApp,
  router: DirectRouter,
  options: { readonly websocket?: boolean } = {},
): DirectNodeMiddleware {
  app.markReady();
  const middleware = createDirectNodeRequestHandler(router);
  if (options.websocket !== true) {
    return { middleware };
  }
  const wsServer = createNodeWebSocketServer((request) => router.resolveWebSocket(request));
  return {
    handleUpgrade(incoming, socket, head) {
      void wsServer.handleUpgrade(incoming, socket, head).catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
    },
    middleware,
  };
}

export async function startDirectNodeServer(
  app: DirectApp,
  router: DirectRouter,
  options: { readonly websocket?: boolean } = {},
): Promise<HttpServer> {
  const unixSocket = process.env.NITRO_UNIX_SOCKET || undefined;
  const host = process.env.NITRO_HOST || process.env.HOST || undefined;
  const rawPort = process.env.NITRO_PORT || process.env.PORT || "3000";
  const parsedPort = Number.parseInt(rawPort, 10);
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 3000;
  const sslCert = process.env.NITRO_SSL_CERT;
  const sslKey = process.env.NITRO_SSL_KEY;
  const useHttps = Boolean(sslCert && sslKey);
  const protocol: "http" | "https" = useHttps ? "https" : "http";

  const pendingWaitUntil = new Set<Promise<unknown>>();
  const waitUntil = (promise: Promise<unknown>): void => {
    const tracked = Promise.resolve(promise)
      .catch(() => undefined)
      .finally(() => {
        pendingWaitUntil.delete(tracked);
      });
    pendingWaitUntil.add(tracked);
  };
  const drainWaitUntil = async (): Promise<void> => {
    while (pendingWaitUntil.size > 0) {
      await Promise.all(pendingWaitUntil);
    }
  };
  const fetchContext: DirectFetchContext = { waitUntil };
  const baseRequestHandler = createDirectNodeRequestHandler(router, fetchContext);

  interface TrackedConnection {
    socket: Socket;
    inFlight: number;
    upgraded: boolean;
  }
  const connections = new Map<Socket, TrackedConnection>();
  const tcpSocketOf = (socket: Socket): Socket =>
    (socket as Socket & { readonly _parent?: Socket | null })._parent ?? socket;
  let shuttingDown = false;

  const requestHandler = (incoming: IncomingMessage, res: ServerResponse) => {
    const conn = connections.get(tcpSocketOf(incoming.socket));
    if (conn !== undefined) {
      conn.inFlight += 1;
      let settled = false;
      const onDone = () => {
        if (settled) return;
        settled = true;
        conn.inFlight -= 1;
        if (shuttingDown && conn.inFlight === 0 && !conn.upgraded) {
          conn.socket.destroySoon();
        }
      };
      res.once("finish", onDone);
      res.once("close", onDone);
    }
    baseRequestHandler(incoming, res);
  };

  const server: HttpServer = useHttps
    ? createHttpsServer({ cert: sslCert, key: sslKey }, requestHandler)
    : createHttpServer(requestHandler);

  server.on("connection", (socket: Socket) => {
    const entry: TrackedConnection = { inFlight: 0, socket, upgraded: false };
    connections.set(socket, entry);
    socket.once("close", () => connections.delete(socket));
    if (shuttingDown) {
      socket.destroy();
    }
  });
  if (useHttps) {
    server.on("secureConnection", (tlsSocket: TLSSocket) => {
      const entry = connections.get(tcpSocketOf(tlsSocket));
      if (entry !== undefined) {
        entry.socket = tlsSocket;
      }
    });
  }

  let wsServer: NodeWebSocketServer | undefined;
  if (options.websocket === true) {
    wsServer = createNodeWebSocketServer((request) =>
      router.resolveWebSocket(request, fetchContext),
    );
    server.on("upgrade", (incoming, socket: Socket, head) => {
      const conn = connections.get(tcpSocketOf(socket));
      if (conn !== undefined) {
        conn.upgraded = true;
      }
      void wsServer!.handleUpgrade(incoming, socket, head).catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
    });
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.runShutdown();
    const timeoutSeconds = Number(process.env.SERVER_SHUTDOWN_TIMEOUT ?? "5");
    const timeoutMs =
      Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? timeoutSeconds * 1000 : 5_000;
    const closePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    for (const conn of connections.values()) {
      if (conn.inFlight === 0 && !conn.upgraded) {
        conn.socket.destroy();
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([closePromise, drainWaitUntil()]),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          wsServer?.closeAll(1001, "Server shutting down");
          server.closeAllConnections?.();
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    wsServer?.closeAll(1001, "Server closed");
    connections.clear();
    await app.runClose();
    process.exit(0);
  };

  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });

  await new Promise<void>((resolve) => {
    server.once("error", (error) => {
      console.error("[eve] Failed to start server:", error);
      process.exitCode = 1;
      resolve();
    });
    const onListening = () => {
      const address = server.address();
      app.markReady();
      if (typeof address === "string") {
        console.log(`Listening on unix://${address}`);
      } else {
        const info = address as AddressInfo | null;
        const boundPort = info?.port ?? port;
        const rawHost = host ?? info?.address ?? "localhost";
        const displayHost =
          rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
        console.log(`Listening on ${protocol}://${displayHost}:${boundPort}/`);
      }
      resolve();
    };
    if (unixSocket !== undefined) {
      server.listen(unixSocket, onListening);
    } else if (host !== undefined) {
      server.listen(port, host, onListening);
    } else {
      server.listen(port, onListening);
    }
  });

  return server;
}
