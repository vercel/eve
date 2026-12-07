import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type OutgoingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseUrl } from "node:url";

import { MockLanguageModelV4 } from "ai/test";
import { createServer as createViteServer } from "vite";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { createAgent } from "#embed/create-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import {
  DEVELOPMENT_PROXY_PEER_HEADER,
  markEveDevHttpServer,
  resolveDevelopmentClientAddress,
} from "#internal/nitro/dev-client-address.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { localDev, placeholderAuth, vercelOidc } from "#public/channels/auth.js";
import { eveChannel } from "#public/channels/eve.js";
import { resolveEveDestinationPrefix } from "#public/next/server.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createEveVitePlugin } from "#shared/vite-eve-plugin.js";

const LAN_CLIENT = "192.0.2.10";

async function createAppRoot(): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-dev-proxy-"));
  onTestFinished(async () => await rm(appRoot, { force: true, recursive: true }));
  return appRoot;
}

async function startDevServer(appRoot: string, peer?: string): Promise<string> {
  vi.stubEnv("EVE_DEV", "1");
  onTestFinished(() => void vi.unstubAllEnvs());
  const agent = await createAgent({
    channels: { eve: eveChannel({ auth: [vercelOidc(), localDev(), placeholderAuth()] }) },
    model: markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "dev-proxy-scenario",
        provider: "eve-test",
      }),
    ),
    modelContextWindowTokens: 200_000,
    name: "dev-proxy-agent",
    sandbox: JustBashSandbox.environment(),
  });
  const httpServer = peer === undefined ? undefined : createServer();
  if (httpServer !== undefined) {
    spoofPeer(httpServer, peer);
    await listen(httpServer);
  }
  const server = await startInProcessHttpServer({ agent, appRoot, server: httpServer });
  onTestFinished(async () => await server.close());
  return server.url;
}

function spoofPeer(server: Server, peer: string | undefined): void {
  if (peer === undefined) return;
  server.prependListener("connection", (socket: Socket) => {
    Object.defineProperty(socket, "remoteAddress", { value: peer });
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    async () =>
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

async function startNextRewriteFront(
  target: string,
  peer?: string,
  rewritePath: (url: string) => string = (url) => url,
): Promise<string> {
  const { proxyRequest } = (await import("next/dist/server/lib/router-utils/proxy-request.js")) as {
    proxyRequest: (...args: unknown[]) => Promise<unknown>;
  };
  const destination = (url = "/") => parseUrl(`${target}${rewritePath(url)}`, true);
  const server = createServer((request, response) => {
    void proxyRequest(request, response, destination(request.url));
  });
  server.on("upgrade", (request, socket, head) => {
    void proxyRequest(request, socket, destination(request.url), head).catch(() => {});
  });
  spoofPeer(server, peer);
  return await listen(server);
}

async function startViteProxyFront(target: string, peer?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "eve-vite-front-"));
  onTestFinished(async () => await rm(root, { force: true, recursive: true }));
  vi.stubEnv("EVE_BASE_URL", target);
  onTestFinished(() => void vi.unstubAllEnvs());
  const vite = await createViteServer({
    configFile: false,
    logLevel: "silent",
    plugins: [createEveVitePlugin({ host: { label: "Vite", slug: "vite" }, options: {} })],
    root,
    server: {
      host: "127.0.0.1",
      port: 0,
    },
  });
  onTestFinished(async () => await vite.close());
  spoofPeer(vite.httpServer as Server, peer);
  await vite.listen();
  return `http://127.0.0.1:${String((vite.httpServer!.address() as AddressInfo).port)}`;
}

async function createSessionStatus(
  origin: string,
  headers: OutgoingHttpHeaders = {},
  path = EVE_SESSION_ROUTE_PATH,
) {
  return await new Promise<number>((resolve, reject) => {
    const request = httpRequest(`${origin}${path}`, { headers, method: "POST" });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

describe("eve dev behind a framework dev proxy", () => {
  it("admits direct loopback callers and refuses direct LAN callers even with a forged peer header", async () => {
    const loopbackTarget = await startDevServer(await createAppRoot());
    expect(await createSessionStatus(loopbackTarget)).toBe(202);

    const lanTarget = await startDevServer(await createAppRoot(), LAN_CLIENT);
    expect(
      await createSessionStatus(lanTarget, {
        [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1",
      }),
    ).toBe(401);
  });

  it("admits a local browser and refuses a LAN client through the eve Vite plugin", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);

    expect(await createSessionStatus(await startViteProxyFront(target))).toBe(202);
    const lanFront = await startViteProxyFront(target, LAN_CLIENT);
    expect(await createSessionStatus(lanFront)).toBe(401);
    expect(
      await createSessionStatus(lanFront, {
        [DEVELOPMENT_PROXY_PEER_HEADER]: ["127.0.0.1", "127.0.0.1"],
      }),
    ).toBe(401);
  });

  it("admits a local browser and refuses a LAN client through a withEve rewrite", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    vi.stubEnv("EVE_BASE_URL", target);
    vi.stubEnv("NODE_ENV", "development");
    expect(
      await resolveEveDestinationPrefix({ appRoot, productionDestinationPrefix: "/unused" }),
    ).toBe(target);

    expect(await createSessionStatus(await startNextRewriteFront(target))).toBe(202);
    expect(await createSessionStatus(await startNextRewriteFront(target, LAN_CLIENT))).toBe(401);
  });

  it("overwrites forged peer headers from a LAN client through a withEve rewrite", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    vi.stubEnv("EVE_BASE_URL", target);
    vi.stubEnv("NODE_ENV", "development");
    await resolveEveDestinationPrefix({ appRoot, productionDestinationPrefix: "/unused" });

    const front = await startNextRewriteFront(target, LAN_CLIENT);
    expect(
      await createSessionStatus(front, {
        [DEVELOPMENT_PROXY_PEER_HEADER]: ["127.0.0.1", "127.0.0.1"],
        "x-forwarded-for": "127.0.0.1",
      }),
    ).toBe(401);
  });

  it("refuses LAN clients on case-insensitive and locale-prefixed Next.js rewrites", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    vi.stubEnv("EVE_BASE_URL", target);
    vi.stubEnv("NODE_ENV", "development");
    await resolveEveDestinationPrefix({ appRoot, productionDestinationPrefix: "/unused" });

    const rewriteToSession = (url: string) => url.replace(/^\/(?:en\/)?eve\/v1/iu, "/eve/v1");
    const lanFront = await startNextRewriteFront(target, LAN_CLIENT, rewriteToSession);
    expect(await createSessionStatus(lanFront, {}, "/EVE/V1/session")).toBe(401);
    expect(await createSessionStatus(lanFront, {}, "/en/eve/v1/session")).toBe(401);

    const localFront = await startNextRewriteFront(target, undefined, rewriteToSession);
    expect(await createSessionStatus(localFront, {}, "/EVE/V1/session")).toBe(202);
  });

  it("stamps WebSocket upgrades forwarded by a withEve rewrite regardless of path casing", async () => {
    const appRoot = await createAppRoot();
    vi.stubEnv("EVE_BASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("NODE_ENV", "development");
    await resolveEveDestinationPrefix({ appRoot, productionDestinationPrefix: "/unused" });

    const upstream = createServer();
    markEveDevHttpServer(upstream);
    const resolved = new Promise<string | undefined>((resolve) => {
      upstream.on("upgrade", (request, socket: Socket) => {
        resolve(resolveDevelopmentClientAddress(request.headers, request.socket.remoteAddress));
        socket.destroy();
      });
    });
    const front = await startNextRewriteFront(await listen(upstream), LAN_CLIENT, (url) =>
      url.toLowerCase(),
    );
    const socket = new WebSocket(`${front.replace("http:", "ws:")}/EVE/V1/voice`);
    socket.addEventListener("error", () => {});
    expect(await resolved).toBe(LAN_CLIENT);
  });
});
