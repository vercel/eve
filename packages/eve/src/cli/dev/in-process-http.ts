import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import type { HttpRouteDefinition, RouteHandlerArgs } from "#channel/routes.js";
import { createAttachSessionFn } from "#channel/session.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { eveChannel } from "#eve-channel/index.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import type { EveAuthResult } from "#eve-channel/types.js";
import { createInProcessRuntime } from "#execution/in-process/runtime.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  attachAgentInfoRouteResponse,
  attachHomeRouteMetadata,
  attachRouteChannelName,
  attachRouteSessionCreator,
} from "#internal/nitro/routes/channel-route-context.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";

const log = createLogger("cli.dev.in-process-http");

export interface InProcessHttpServerOptions {
  readonly agent: SessionAgent;
  readonly caller?: SessionAuthContext;
  readonly host?: string;
  readonly port?: number;
}

export interface InProcessHttpServerHandle {
  readonly port: number;
  readonly runtime: Runtime;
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
  const channelName = "eve";
  const release = holdSessionAgent(agent);
  const runtime = createInProcessRuntime({ agent });
  const channel = eveChannel({
    auth: async (): Promise<EveAuthResult> => ({ ...caller, allowAgentInfo: true }),
  });
  const adapter = isCompiledChannel(channel) ? channel.adapter : { kind: "http" };
  const routes = channel.routes.flatMap((route) =>
    route.transport === "websocket" ? [] : [route],
  );
  const operations = createChannelOperations({
    adapter,
    channelName,
    runtime,
    turnPolicy: channel.turnPolicy,
  });
  const attachSession = createAttachSessionFn(runtime, {
    channelName,
    turnPolicy: channel.turnPolicy,
  });
  const unsupported = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} isn't available on the in-process dev server.`);
  };

  const handleRequest = async (request: Request): Promise<Response> => {
    const pathname = new URL(request.url).pathname;
    for (const route of routes) {
      if (route.method !== request.method) continue;
      const params = matchRoute(route, pathname);
      if (params === undefined) continue;
      const args: RouteHandlerArgs = {
        attachSession,
        describe: unsupported("Describing the agent"),
        experimental: {
          subscriptions: {
            emit: unsupported("Channel subscriptions"),
          },
        },
        from: operations.from,
        invokeTool: unsupported("Running a tool outside a session"),
        listSkillFiles: unsupported("Listing skill files"),
        params,
        readSkill: unsupported("Reading skill files"),
        requestIp: null,
        resolveSession: operations.resolveSession,
        to: () => {
          throw new Error("Cross-channel delivery isn't available on the in-process dev server.");
        },
        waitUntil: (task) => {
          void Promise.resolve(task).catch((error: unknown) =>
            logError(log, "in-process dev background task failed", error, { channelName }),
          );
        },
      };
      attachRouteChannelName(args, channelName);
      attachHomeRouteMetadata(args, { agentName: agent.name ?? agent.id });
      attachAgentInfoRouteResponse(args, async () =>
        Response.json({ error: "No inspection payload.", ok: false }, { status: 404 }),
      );
      attachRouteSessionCreator(args, async (input) => {
        const deliveryId = input.deliveryId ?? input.delivery?.deliveryId ?? randomUUID();
        const result = await runtime.createSession({
          ...input,
          adapter,
          channelName,
          delivery:
            input.delivery ??
            (input.input.message !== undefined
              ? {
                  channelKind: adapter.kind,
                  channelName,
                  deliveryId,
                  receivedAt: new Date().toISOString(),
                  requestId: deliveryId,
                }
              : undefined),
          requestId: deliveryId,
        });
        return {
          ...result,
          deliveryId,
        };
      });
      try {
        return await route.handler(request, args);
      } catch (error) {
        const commandError = sessionCommandErrorResponse(error);
        if (commandError !== undefined) return commandError;
        const errorId = logError(log, "in-process dev route failed", error, { pathname });
        return Response.json(
          { error: "Channel handler failed.", errorId, ok: false },
          { status: 500 },
        );
      }
    }
    return Response.json({ error: "Not found.", ok: false }, { status: 404 });
  };

  const server = createServer((req, res) => {
    void serveNodeRequest(req, res, handleRequest);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const boundPort = address.port;
  const url = `http://${host}:${boundPort}`;

  return {
    port: boundPort,
    runtime,
    url,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await runtime.dispose();
      release();
    },
  };
}

function matchRoute(
  route: HttpRouteDefinition,
  pathname: string,
): Readonly<Record<string, string>> | undefined {
  const patternParts = route.path.split("/").filter(Boolean);
  const pathParts = pathname.split("/").filter(Boolean);
  if (patternParts.length !== pathParts.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i]!;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return params;
}

async function serveNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (request: Request) => Promise<Response>,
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
    const response = await handle(new Request(url, init));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (response.body === null) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (controller.signal.aborted || res.destroyed) break;
        res.write(next.value);
      }
    } finally {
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
