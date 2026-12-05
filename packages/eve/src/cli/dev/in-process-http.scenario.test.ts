import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { createAgent } from "#embed/create-agent.js";
import {
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER,
  DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER,
  readDevelopmentProxySecret,
  resolveDevelopmentClientAddress,
  trustDevelopmentProxyFor,
} from "#internal/nitro/dev-proxy-provenance.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { localDev, placeholderAuth, vercelOidc } from "#public/channels/auth.js";
import { eveChannel } from "#public/channels/eve.js";
import { resolveEveDestinationPrefix } from "#public/next/server.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { resolveEveAgentDevServer } from "#shared/framework-eve-integration.js";

const LAN_CLIENT = "192.0.2.10";
const USER_HOME_VARIABLES = ["HOME", "USERPROFILE"] as const;
const userHome = { directory: "", previous: new Map<string, string | undefined>() };

beforeAll(async () => {
  userHome.directory = await mkdtemp(join(tmpdir(), "eve-dev-proxy-home-"));
  for (const name of USER_HOME_VARIABLES) {
    userHome.previous.set(name, process.env[name]);
    process.env[name] = userHome.directory;
  }
});

afterAll(async () => {
  for (const [name, value] of userHome.previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(userHome.directory, { force: true, recursive: true });
});

async function createAppRoot(): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), "eve-dev-proxy-"));
  onTestFinished(async () => {
    (await trustDevelopmentProxyFor(appRoot))();
    await rm(appRoot, { force: true, recursive: true });
  });
  return appRoot;
}

async function startDevServer(appRoot: string): Promise<string> {
  vi.stubEnv("EVE_DEV", "1");
  vi.stubEnv("__VERCEL_DEV_RUNNING", undefined);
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
  const server = await startInProcessHttpServer({ agent, appRoot });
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

async function startNextRewriteFront(target: string, peer?: string): Promise<string> {
  const { proxyRequest } = (await import("next/dist/server/lib/router-utils/proxy-request.js")) as {
    proxyRequest: (...args: unknown[]) => Promise<unknown>;
  };
  const destination = (url = "/") => parseUrl(`${target}${url}`, true);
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
  const vite = await createViteServer({
    configFile: false,
    logLevel: "silent",
    root,
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: { "/eve": { changeOrigin: true, target, xfwd: true } },
    },
  });
  onTestFinished(async () => await vite.close());
  spoofPeer(vite.httpServer as Server, peer);
  await vite.listen();
  return `http://127.0.0.1:${String((vite.httpServer!.address() as AddressInfo).port)}`;
}

async function createSessionStatus(origin: string, headers: OutgoingHttpHeaders = {}) {
  return await new Promise<number>((resolve, reject) => {
    const request = httpRequest(`${origin}${EVE_SESSION_ROUTE_PATH}`, { headers, method: "POST" });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

describe("eve dev behind a framework dev proxy", () => {
  it("admits direct loopback callers", async () => {
    const target = await startDevServer(await createAppRoot());
    expect(await createSessionStatus(target)).toBe(202);
  });

  it("admits a local browser and refuses a LAN client through a withEve rewrite", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    await trustDevelopmentProxyFor(appRoot);
    expect(await createSessionStatus(await startNextRewriteFront(target))).toBe(202);
    expect(await createSessionStatus(await startNextRewriteFront(target, LAN_CLIENT))).toBe(401);
  });

  it("refuses provenance a LAN client forges, including duplicated headers", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    await trustDevelopmentProxyFor(appRoot);
    const front = await startNextRewriteFront(target, LAN_CLIENT);
    expect(
      await createSessionStatus(front, {
        [DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER]: ["127.0.0.1", "127.0.0.1"],
        [DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER]: ["forged", "forged"],
        "x-forwarded-for": "127.0.0.1",
      }),
    ).toBe(401);
  });

  it("refuses every caller of a rewrite that does not sign the client address", async () => {
    const target = await startDevServer(await createAppRoot());
    expect(await createSessionStatus(await startNextRewriteFront(target))).toBe(401);
  });

  it("signs callers of a withEve rewrite to an eve dev server set by EVE_BASE_URL", async () => {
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

  it("admits a local browser and refuses a LAN client through the eve Vite proxy", async () => {
    const appRoot = await createAppRoot();
    const target = await startDevServer(appRoot);
    vi.stubEnv("EVE_BASE_URL", target);
    const handle = await resolveEveAgentDevServer(
      { appRoot, publicRoutePrefix: "" },
      { label: "Vite", slug: "vite" },
      undefined,
    );
    expect(await createSessionStatus(await startViteProxyFront(handle.origin))).toBe(202);
    expect(await createSessionStatus(await startViteProxyFront(handle.origin, LAN_CLIENT))).toBe(
      401,
    );
  });

  it("signs WebSocket upgrades forwarded by a withEve rewrite", async () => {
    const appRoot = await createAppRoot();
    const secret = await readDevelopmentProxySecret(appRoot);
    await trustDevelopmentProxyFor(appRoot);
    const upstream = createServer();
    const resolved = new Promise<string | null | undefined>((resolve) => {
      upstream.on("upgrade", (request, socket: Socket) => {
        resolve(
          resolveDevelopmentClientAddress(
            request.headers,
            request.socket.remoteAddress,
            new Set([secret]),
          ),
        );
        socket.destroy();
      });
    });
    const front = await startNextRewriteFront(await listen(upstream), LAN_CLIENT);
    const socket = new WebSocket(`${front.replace("http:", "ws:")}/eve/v1/voice`);
    socket.addEventListener("error", () => {});
    expect(await resolved).toBe(LAN_CLIENT);
  });

  it("keeps one owner-only provenance secret per app outside the app", async () => {
    const appRoot = await createAppRoot();
    await mkdir(join(appRoot, ".eve"), { recursive: true });
    await writeFile(join(appRoot, ".eve", "dev-proxy-secret"), "exposed-legacy-secret");
    const secrets = await Promise.all([1, 2, 3].map(() => readDevelopmentProxySecret(appRoot)));
    expect(new Set(secrets).size).toBe(1);
    expect(secrets[0]).not.toBe("exposed-legacy-secret");
    expect(await readDevelopmentProxySecret(appRoot)).toBe(secrets[0]);
    expect(await readdir(join(appRoot, ".eve"))).toEqual([]);
    const secretDirectory = join(userHome.directory, ".eve", "dev-proxy");
    const files = await readdir(secretDirectory);
    const contents = await Promise.all(
      files.map(async (file) => await readFile(join(secretDirectory, file), "utf8")),
    );
    const secretPath = join(secretDirectory, files[contents.indexOf(secrets[0] ?? "")] ?? "");
    expect(contents).toContain(secrets[0]);
    if (process.platform !== "win32") {
      expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
    }
  });
});
