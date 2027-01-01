import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";

import { H3Core } from "nitro/h3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEVELOPMENT_PROXY_PEER_HEADER } from "#internal/http/dev-client-address.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import { EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE } from "#shared/eve-route-path.js";

import eveRoutePathGuardPlugin from "./route-path-guard-plugin.js";

const nuxtKit = vi.hoisted(() => ({
  definition: undefined as
    | {
        readonly defaults?: Record<string, unknown>;
        readonly setup: (options: Record<string, unknown>, nuxt: FakeNuxt) => Promise<void>;
      }
    | undefined,
}));

vi.mock("@nuxt/kit", () => ({
  addImports: vi.fn(),
  addServerPlugin: vi.fn(),
  defineNuxtModule: (definition: NonNullable<typeof nuxtKit.definition>) => {
    nuxtKit.definition = definition;
    return definition;
  },
  extendRouteRules: vi.fn(),
}));

vi.mock("#framework/eve-integration.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#framework/eve-integration.js")>()),
  addEveVercelServices: vi.fn(async () => undefined),
  resolveEveAgentDevServer: vi.fn(async () => ({ origin: "http://127.0.0.1:49152" })),
  resolveEveAgents: vi.fn(async (projectRoot: string) => [
    { appRoot: projectRoot, publicRoutePrefix: "" },
  ]),
}));

const { addImports, addServerPlugin, extendRouteRules } = await import("@nuxt/kit");
const { addEveVercelServices, resolveEveAgentDevServer, resolveEveAgents } =
  await import("#framework/eve-integration.js");

await import("./module.js");

interface FakeNuxt {
  readonly options: {
    readonly dev: boolean;
    readonly rootDir: string;
    readonly nitro: { vercel?: { config?: unknown; functions?: { maxDuration: number } } };
    readonly vite: {
      optimizeDeps?: { include?: string[] };
      server?: { fs?: { deny?: string[] } };
    };
  };
  readonly hook: (name: string, handler: (...args: unknown[]) => unknown) => void;
  readonly runHook: (name: string, ...args: unknown[]) => Promise<void>;
}

function createNuxt(input: {
  readonly dev: boolean;
  readonly rootDir?: string;
  readonly nitro?: FakeNuxt["options"]["nitro"];
}): FakeNuxt {
  const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  return {
    options: {
      dev: input.dev,
      nitro: input.nitro ?? {},
      rootDir: input.rootDir ?? "/app",
      vite: {},
    },
    hook(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    async runHook(name, ...args) {
      for (const handler of handlers.get(name) ?? []) {
        await handler(...args);
      }
    },
  };
}

async function setupModule(input: {
  readonly dev: boolean;
  readonly options?: Record<string, unknown>;
  readonly rootDir?: string;
  readonly nitro?: FakeNuxt["options"]["nitro"];
}): Promise<FakeNuxt> {
  const definition = nuxtKit.definition;
  if (definition === undefined) throw new Error("the eve Nuxt module did not register");

  const nuxt = createNuxt(input);
  await definition.setup({ ...definition.defaults, ...input.options }, nuxt);
  await nuxt.runHook("modules:done");
  return nuxt;
}

beforeEach(() => {
  vi.stubEnv("EVE_BASE_URL", undefined);
  vi.stubEnv("EVE_NUXT_PRODUCTION_ORIGIN", undefined);
  vi.stubEnv("EVE_NUXT_PRODUCTION_PORT", undefined);
  vi.stubEnv("NITRO_APP_BASE_URL", undefined);
  vi.stubEnv("NUXT_APP_BASE_URL", undefined);
  vi.stubEnv("VERCEL", undefined);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("eve/nuxt module", () => {
  it("auto-imports useEveAgent and proxies eve routes to a shared dev server", async () => {
    const nuxt = await setupModule({ dev: true });

    expect(addImports).toHaveBeenCalledWith({ name: "useEveAgent", from: "eve/vue" });
    expect(nuxt.options.vite.optimizeDeps?.include).toContain("eve/vue");
    expect(nuxt.options.vite.server?.fs?.deny).toEqual(
      expect.arrayContaining([".env", "**/.eve/**"]),
    );
    expect(resolveEveAgents).toHaveBeenCalledWith("/app");
    expect(resolveEveAgentDevServer).toHaveBeenCalledWith(
      { appRoot: "/app", publicRoutePrefix: "" },
      { label: "Nuxt", slug: "nuxt" },
      undefined,
    );
    expect(extendRouteRules).toHaveBeenCalledWith(`${EVE_ROUTE_PREFIX}/**`, {
      proxy: `http://127.0.0.1:49152${EVE_ROUTE_PREFIX}/**`,
    });
    expect(addServerPlugin).toHaveBeenCalledWith(
      expect.stringMatching(/route-path-guard-plugin\.(?:ts|js)$/),
    );
  });

  it.each([undefined, "https://agent.example.com"])(
    "stamps the real socket peer on dev requests and detaches on close (remote: %s)",
    async (remote) => {
      const nuxt = await setupModule({ dev: true, options: { remote } });
      const server = new EventEmitter();
      const seen: (string | string[] | undefined)[] = [];
      server.on("request", (req: IncomingMessage) => {
        seen.push(req.headers[DEVELOPMENT_PROXY_PEER_HEADER]);
      });

      await nuxt.runHook("listen", server);

      server.emit("request", {
        headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" },
        rawHeaders: ["X-Eve-Dev-Proxy-Peer", "127.0.0.1"],
        socket: { remoteAddress: "192.0.2.10" },
        url: "/eve/v1/session",
      });
      server.emit("request", {
        headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" },
        rawHeaders: [],
        socket: { remoteAddress: "192.0.2.11" },
        url: "/EVE/V1/session",
      });

      expect(seen).toEqual(["192.0.2.10", "192.0.2.11"]);

      await nuxt.runHook("close");
      server.emit("request", {
        headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "after-close" },
        rawHeaders: [],
        socket: { remoteAddress: "192.0.2.10" },
        url: "/eve/v1/session",
      });
      expect(seen.at(-1)).toBe("after-close");
    },
  );

  it("forwards eveRoot and devServerTimeoutMs and stops spawned servers on Nuxt close", async () => {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    vi.mocked(resolveEveAgentDevServer).mockResolvedValueOnce({
      origin: "http://127.0.0.1:49152",
      process: child,
    });

    const nuxt = await setupModule({
      dev: true,
      options: { devServerTimeoutMs: 5_000, eveRoot: "agent" },
    });

    expect(resolveEveAgents).toHaveBeenCalledWith("/app/agent");
    expect(resolveEveAgentDevServer).toHaveBeenCalledWith(
      { appRoot: "/app/agent", publicRoutePrefix: "" },
      { label: "Nuxt", slug: "nuxt" },
      5_000,
    );
    expect(kill).not.toHaveBeenCalled();

    await nuxt.runHook("close");

    expect(kill).toHaveBeenCalledOnce();
  });

  it("rejects a non-positive devServerTimeoutMs", async () => {
    await expect(setupModule({ dev: true, options: { devServerTimeoutMs: -1 } })).rejects.toThrow(
      /Nuxt development server timeout/,
    );
  });

  it("skips workspace discovery in dev when EVE_BASE_URL is configured", async () => {
    vi.stubEnv("EVE_BASE_URL", "https://agent.example.com/root");
    vi.mocked(resolveEveAgentDevServer).mockResolvedValueOnce({
      origin: "https://agent.example.com",
    });

    await setupModule({ dev: true });

    expect(resolveEveAgents).not.toHaveBeenCalled();
    expect(resolveEveAgentDevServer).toHaveBeenCalledWith(
      { appRoot: "/app", publicRoutePrefix: "" },
      { label: "Nuxt", slug: "nuxt" },
      undefined,
    );
    expect(extendRouteRules).toHaveBeenCalledWith(`${EVE_ROUTE_PREFIX}/**`, {
      proxy: `https://agent.example.com${EVE_ROUTE_PREFIX}/**`,
    });
  });

  it("proxies to the configured production origin outside Vercel", async () => {
    vi.stubEnv("EVE_NUXT_PRODUCTION_ORIGIN", "https://agent.example.com");

    await setupModule({ dev: false });

    expect(resolveEveAgentDevServer).not.toHaveBeenCalled();
    expect(extendRouteRules).toHaveBeenCalledWith(`${EVE_ROUTE_PREFIX}/**`, {
      proxy: `https://agent.example.com${EVE_ROUTE_PREFIX}/**`,
    });
  });

  it("keeps each workspace member prefix on a configured production origin", async () => {
    vi.stubEnv("EVE_NUXT_PRODUCTION_ORIGIN", "https://agent.example.com/root");
    vi.mocked(resolveEveAgents).mockResolvedValueOnce([
      {
        appRoot: "/app/agents/alpha",
        name: "alpha",
        publicRoutePrefix: "/eve/alpha",
        workspaceMember: true,
      },
      {
        appRoot: "/app/agents/beta",
        name: "beta",
        publicRoutePrefix: "/eve/beta",
        workspaceMember: true,
      },
    ]);

    await setupModule({ dev: false });

    expect(extendRouteRules).toHaveBeenCalledWith("/eve/alpha/v1/**", {
      proxy: "https://agent.example.com/eve/alpha/v1/**",
    });
    expect(extendRouteRules).toHaveBeenCalledWith("/eve/beta/v1/**", {
      proxy: "https://agent.example.com/eve/beta/v1/**",
    });
  });

  it("proxies workspace agents with per-agent prefixes and production port offsets", async () => {
    vi.stubEnv("EVE_NUXT_PRODUCTION_PORT", "5100");
    vi.mocked(resolveEveAgents).mockResolvedValueOnce([
      {
        appRoot: "/app/agents/alpha",
        name: "alpha",
        publicRoutePrefix: "/eve/alpha",
        workspaceMember: true,
      },
      {
        appRoot: "/app/agents/beta",
        name: "beta",
        publicRoutePrefix: "/eve/beta",
        workspaceMember: true,
      },
    ]);

    await setupModule({ dev: false });

    expect(extendRouteRules).toHaveBeenCalledWith("/eve/alpha/v1/**", {
      proxy: `http://127.0.0.1:5100${EVE_ROUTE_PREFIX}/**`,
    });
    expect(extendRouteRules).toHaveBeenCalledWith("/eve/beta/v1/**", {
      proxy: `http://127.0.0.1:5101${EVE_ROUTE_PREFIX}/**`,
    });
  });

  it("merges the generated eve service into the Nitro Vercel config on Vercel builds", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.mocked(addEveVercelServices).mockImplementationOnce(async (readConfig) => ({
      ...(await readConfig()),
      services: { eve: { entrypoint: "agent", framework: "eve" } },
    }));

    const existingConfig = { routes: [{ src: "/existing", dest: "/api" }] };
    const functions = { maxDuration: 60 };
    const nuxt = await setupModule({
      dev: false,
      nitro: { vercel: { config: existingConfig, functions } },
      options: { eveBuildCommand: "pnpm build:eve", eveRoot: "agent" },
    });

    expect(addEveVercelServices).toHaveBeenCalledWith(expect.any(Function), {
      agents: [{ appRoot: "/app/agent", publicRoutePrefix: "" }],
      eveBuildCommand: "pnpm build:eve",
      host: { label: "Nuxt", slug: "nuxt" },
      hostRoot: "/app",
    });
    expect(nuxt.options.nitro.vercel).toEqual({
      config: {
        routes: [{ src: "/existing", dest: "/api" }],
        services: { eve: { entrypoint: "agent", framework: "eve" } },
      },
      functions,
    });
    expect(extendRouteRules).not.toHaveBeenCalled();
  });

  it("prepends a Vercel edge rewrite without generating a service for a remote agent", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("EVE_BASE_URL", "https://dev-agent.example.com");
    const existingRoute = { src: "/(.*)", dest: "/api" };
    const functions = { maxDuration: 60 };

    const nuxt = await setupModule({
      dev: false,
      nitro: { vercel: { config: { routes: [existingRoute], version: 3 }, functions } },
      options: { remote: "  https://agent.example.com/  " },
    });

    expect(nuxt.options.nitro.vercel).toEqual({
      config: {
        routes: [
          {
            ...EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE,
            headers: { "cache-control": "no-store" },
          },
          { src: "^/eve/v1/(.*)$", dest: "https://agent.example.com/eve/v1/$1" },
          existingRoute,
        ],
        version: 3,
      },
      functions,
    });
    expect(addEveVercelServices).not.toHaveBeenCalled();
    expect(addServerPlugin).not.toHaveBeenCalled();
    expect(extendRouteRules).not.toHaveBeenCalled();
    expect(resolveEveAgents).not.toHaveBeenCalled();
  });

  it.each([
    { dev: false, baseUrl: "https://dev-agent.example.com", origin: "https://agent.example.com" },
    { dev: true, baseUrl: undefined, origin: "https://agent.example.com" },
    {
      dev: true,
      baseUrl: "https://dev-agent.example.com/path",
      origin: "https://dev-agent.example.com",
    },
  ])(
    "proxies without a local agent (dev: $dev, EVE_BASE_URL: $baseUrl)",
    async ({ dev, baseUrl, origin }) => {
      vi.stubEnv("VERCEL", dev ? "1" : undefined);
      vi.stubEnv("EVE_BASE_URL", baseUrl);
      vi.stubEnv("EVE_NUXT_PRODUCTION_ORIGIN", "https://other-agent.example.com");

      const nuxt = await setupModule({
        dev,
        options: { remote: " https://agent.example.com/path " },
      });

      expect(extendRouteRules).toHaveBeenCalledExactlyOnceWith("/eve/v1/**", {
        proxy: `${origin}/eve/v1/**`,
      });
      expect(nuxt.options.nitro.vercel).toBeUndefined();
      expect(resolveEveAgents).not.toHaveBeenCalled();
      expect(resolveEveAgentDevServer).not.toHaveBeenCalled();
    },
  );

  it.each(["", " \t "])("uses the local agent when remote is blank (%j)", async (remote) => {
    await setupModule({ dev: true, options: { remote } });

    expect(resolveEveAgents).toHaveBeenCalledWith("/app");
    expect(extendRouteRules).toHaveBeenCalledExactlyOnceWith("/eve/v1/**", {
      proxy: "http://127.0.0.1:49152/eve/v1/**",
    });
  });

  it("rejects non-HTTP remote URLs", async () => {
    await expect(
      setupModule({ dev: false, options: { remote: "file:///tmp/agent" } }),
    ).rejects.toThrow(/eve\.remote must be an absolute http\(s\) URL/);
  });

  it("leaves the Nitro Vercel config alone when vercel.json owns routing", async () => {
    vi.stubEnv("VERCEL", "1");

    const nuxt = await setupModule({ dev: false });

    expect(addEveVercelServices).toHaveBeenCalledOnce();
    expect(nuxt.options.nitro.vercel).toBeUndefined();
  });

  it("prepends the Nitro path guard ahead of routeRules on a real Nitro 3 H3Core", async () => {
    const h3 = new H3Core();
    const proxied: string[] = [];
    h3["~middleware"].push((event) => {
      proxied.push(event.url.pathname);
      return new Response("proxied", { status: 200 });
    });

    const preWarm = await h3.fetch(new Request("http://localhost/eve/v1/health"));
    expect(preWarm.status).toBe(200);
    proxied.length = 0;

    eveRoutePathGuardPlugin({ h3 });

    const rawDotSegmentRequest = Object.assign(
      new Request("http://localhost/secret", { method: "POST" }),
      {
        runtime: {
          name: "node" as const,
          node: { req: { url: "/eve/v1/../../secret" } as IncomingMessage },
        },
      },
    );
    const rawUrlDotSegmentRequest = new Request("http://localhost/eve/v1/health", {
      method: "POST",
    });
    Object.defineProperty(rawUrlDotSegmentRequest, "url", {
      value: "http://localhost/eve/v1/../../secret",
    });
    const rawControlCharRequests = [
      ["raw tab", "/eve/v1/.\t./.\t./secret"],
      ["raw CR", "/eve/v1/.\r./.\r./secret"],
      ["raw LF", "/eve/v1/.\n./.\n./secret"],
    ].map(([label, rawUrl]) => [
      `GET ${label} (node req.url)`,
      Object.assign(new Request("http://localhost/secret"), {
        runtime: {
          name: "node" as const,
          node: { req: { url: rawUrl } as IncomingMessage },
        },
      }),
    ]) as [string, Request][];

    for (const [label, request] of [
      ["POST /eve/v1/../../secret (node req.url)", rawDotSegmentRequest],
      ["POST /eve/v1/../../secret (raw req.url)", rawUrlDotSegmentRequest],
      ...rawControlCharRequests,
      ["GET /eve/v1/%2e%2e%2fsecret", new Request("http://localhost/eve/v1/%2e%2e%2fsecret")],
      ["GET /eve/v1/a%2f..", new Request("http://localhost/eve/v1/a%2f..")],
      ["GET /eve/v1/foo%5cbar", new Request("http://localhost/eve/v1/foo%5cbar")],
      ["GET /eve/v1/foo%00bar", new Request("http://localhost/eve/v1/foo%00bar")],
      ["GET /eve/v1/.%09./.%09./secret", new Request("http://localhost/eve/v1/.%09./.%09./secret")],
      ["GET /eve/v1/.%0a./secret", new Request("http://localhost/eve/v1/.%0a./secret")],
      ["GET /eve/v1/.%0A./secret", new Request("http://localhost/eve/v1/.%0A./secret")],
      ["GET /eve/v1/.%0d./secret", new Request("http://localhost/eve/v1/.%0d./secret")],
      ["GET /eve/v1/.%0D./secret", new Request("http://localhost/eve/v1/.%0D./secret")],
      [
        "GET /eve/alpha/v1/%2e%2e%2fsecret",
        new Request("http://localhost/eve/alpha/v1/%2e%2e%2fsecret"),
      ],
    ] as const) {
      const response = await h3.fetch(request);
      expect(response.status, label).toBe(404);
    }
    expect(proxied).toEqual([]);

    for (const safe of [
      "/eve/v1/health",
      "/eve/v1/sessions/a..b",
      "/eve/v1/sessions/.hidden",
      "/eve/v1/connections/extensions%2Fcrm/callback",
      "/eve/v1-docs/..",
      "/api/other/..",
    ]) {
      const response = await h3.fetch(new Request(`http://localhost${safe}`));
      expect(response.status, safe).toBe(200);
    }
    expect(proxied).toHaveLength(6);
  });

  it("prepends the Nitro path guard ahead of routeRules for Nitro 2 h3App", () => {
    const h3V1Stack: {
      route: string;
      handler: (event: {
        node?: { req?: { originalUrl?: string; url?: string } };
        path?: string;
      }) => unknown;
    }[] = [{ route: "/", handler: () => "route-rules-proxy" }];
    eveRoutePathGuardPlugin({
      h3App: {
        stack: h3V1Stack,
        use(handler) {
          h3V1Stack.push({ route: "/", handler });
        },
      },
    });
    expect(h3V1Stack).toHaveLength(2);
    const guardV1 = h3V1Stack[0]!.handler;
    for (const unsafe of [
      "/eve/v1/../../secret",
      "/eve/v1/%2e%2e/%2e%2e/secret",
      "/eve/v1/session/%2e%2e/dev/session",
      "/eve/v1/foo%5cbar",
      "/eve/v1/foo\\bar",
      "/eve/v1/foo%00bar",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
      "/eve/alpha/v1/%2e%2e/secret",
    ]) {
      const response = guardV1({
        node: { req: { originalUrl: unsafe, url: unsafe } },
        path: unsafe,
      });
      expect(response, unsafe).toBeInstanceOf(Response);
      expect((response as Response).status, unsafe).toBe(404);
    }
    for (const safe of [
      "/eve/v1/session",
      "/eve/v1/sessions/a..b",
      "/eve/v1/sessions/.hidden",
      "/eve/v1/connections/extensions%2Fcrm/callback",
      "/eve/v1-docs/..",
      "/api/other/..",
    ]) {
      expect(
        guardV1({ node: { req: { originalUrl: safe, url: safe } }, path: safe }),
        safe,
      ).toBeUndefined();
    }
  });

  it("strips non-root app.baseURL before checking eve route path segments in Nitro 2 and Nitro 3", async () => {
    vi.stubEnv("NITRO_APP_BASE_URL", "/my-app");
    const h3 = new H3Core();
    const proxied: string[] = [];
    h3["~middleware"].push((event) => {
      proxied.push(event.url.pathname);
      return new Response("proxied", { status: 200 });
    });
    eveRoutePathGuardPlugin({ h3 });

    const dotSegmentWithBase = Object.assign(
      new Request("http://localhost/secret", { method: "POST" }),
      {
        runtime: {
          name: "node" as const,
          node: { req: { url: "/my-app/eve/v1/../../secret" } as IncomingMessage },
        },
      },
    );
    expect((await h3.fetch(dotSegmentWithBase)).status).toBe(404);
    expect(
      (await h3.fetch(new Request("http://localhost/my-app/eve/v1/%2e%2e%2fsecret"))).status,
    ).toBe(404);
    expect(
      (await h3.fetch(new Request("http://localhost/my-app/eve/alpha/v1/%2e%2e%2fsecret"))).status,
    ).toBe(404);
    expect(proxied).toEqual([]);

    expect((await h3.fetch(new Request("http://localhost/my-app/eve/v1/health"))).status).toBe(200);
    expect(
      (await h3.fetch(new Request("http://localhost/my-app/eve/v1/sessions/a..b"))).status,
    ).toBe(200);
    expect(
      (await h3.fetch(new Request("http://localhost/my-app-other/eve/v1/%2e%2e%2fsecret"))).status,
    ).toBe(200);
    expect(proxied).toHaveLength(3);

    vi.stubEnv("NITRO_APP_BASE_URL", undefined);
    const routerHandler = () => "router";
    const h3V1Stack: {
      route: string;
      handler: (event: {
        node?: { req?: { originalUrl?: string; url?: string } };
        path?: string;
      }) => unknown;
    }[] = [
      { route: "/", handler: () => "route-rules-proxy" },
      { route: "/my-app", handler: routerHandler },
    ];
    eveRoutePathGuardPlugin({
      h3App: {
        stack: h3V1Stack,
        use(handler) {
          h3V1Stack.push({ route: "/", handler });
        },
      },
      router: { handler: routerHandler },
    });
    const guardV1 = h3V1Stack[0]!.handler;
    const blockedV1 = guardV1({
      node: {
        req: {
          originalUrl: "/my-app/eve/v1/../../secret",
          url: "/my-app/eve/v1/../../secret",
        },
      },
      path: "/my-app/eve/v1/../../secret",
    });
    expect(blockedV1).toBeInstanceOf(Response);
    expect((blockedV1 as Response).status).toBe(404);
    expect(
      guardV1({
        node: { req: { originalUrl: "/my-app/eve/v1/health", url: "/my-app/eve/v1/health" } },
        path: "/my-app/eve/v1/health",
      }),
    ).toBeUndefined();
  });

  it("wraps nitroApp.fetch as a fallback when neither h3App.stack nor h3['~middleware'] is present", async () => {
    vi.stubEnv("NITRO_APP_BASE_URL", "/my-app");
    const proxied: string[] = [];
    const nitroApp: {
      fetch: (request: Request) => Response | Promise<Response>;
      h3?: Record<string, unknown>;
    } = {
      fetch: (request) => {
        proxied.push(request.url);
        return new Response("proxied", { status: 200 });
      },
      h3: {},
    };

    eveRoutePathGuardPlugin(nitroApp);

    const rawNodeDotSegment = Object.assign(
      new Request("http://localhost/secret", { method: "POST" }),
      {
        runtime: {
          name: "node" as const,
          node: { req: { url: "/eve/v1/../../secret" } as IncomingMessage },
        },
      },
    );
    const rawBaseUrlDotSegment = Object.assign(
      new Request("http://localhost/secret", { method: "POST" }),
      {
        runtime: {
          name: "node" as const,
          node: { req: { url: "/my-app/eve/v1/../../secret" } as IncomingMessage },
        },
      },
    );

    const rawNamedAgentDotSegment = Object.assign(
      new Request("http://localhost/eve/alpha/secret", { method: "POST" }),
      {
        runtime: {
          name: "node" as const,
          node: { req: { url: "/eve/alpha/v1/%2e%2e/secret" } as IncomingMessage },
        },
      },
    );

    for (const [label, request] of [
      ["raw node req.url dot-segment", rawNodeDotSegment],
      ["raw baseURL node req.url dot-segment", rawBaseUrlDotSegment],
      ["raw named agent node req.url dot-segment", rawNamedAgentDotSegment],
      ["encoded dot-segment", new Request("http://localhost/eve/v1/%2e%2e%2fsecret")],
      ["encoded backslash", new Request("http://localhost/eve/v1/foo%5cbar")],
      ["encoded NUL", new Request("http://localhost/eve/v1/foo%00bar")],
      ["encoded TAB dot-segment", new Request("http://localhost/eve/v1/.%09./.%09./secret")],
      ["encoded LF dot-segment", new Request("http://localhost/eve/v1/.%0A./secret")],
      ["encoded CR dot-segment", new Request("http://localhost/eve/v1/.%0D./secret")],
      ["named agent dot-segment", new Request("http://localhost/eve/alpha/v1/%2e%2e%2fsecret")],
      [
        "baseURL named agent dot-segment",
        new Request("http://localhost/my-app/eve/alpha/v1/%2e%2e%2fsecret"),
      ],
    ] as const) {
      const response = await nitroApp.fetch(request);
      expect(response.status, label).toBe(404);
    }
    expect(proxied).toEqual([]);

    for (const safe of [
      "http://localhost/eve/v1/health",
      "http://localhost/eve/v1/connections/extensions%2Fcrm/callback",
      "http://localhost/my-app/eve/v1/health",
      "http://localhost/api/other/..",
    ]) {
      const response = await nitroApp.fetch(new Request(safe));
      expect(response.status, safe).toBe(200);
    }
    expect(proxied).toHaveLength(4);
  });

  it("throws instead of failing open when nitroApp has no supported middleware or fetch surface", () => {
    for (const unrecognized of [{}, { h3: {} }, { h3App: { stack: [] } }]) {
      expect(() => eveRoutePathGuardPlugin(unrecognized)).toThrow(
        /eve Nitro route path guard could not attach to nitroApp/,
      );
    }
  });
});
