import { stubVercelEnv } from "#testing/vercel-env.js";
import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEVELOPMENT_PROXY_PEER_HEADER } from "#internal/http/dev-client-address.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";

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

const { addImports, extendRouteRules } = await import("@nuxt/kit");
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
    stubVercelEnv();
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
    stubVercelEnv();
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
          { src: "^/eve/v1/(.*)$", dest: "https://agent.example.com/eve/v1/$1" },
          existingRoute,
        ],
        version: 3,
      },
      functions,
    });
    expect(addEveVercelServices).not.toHaveBeenCalled();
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
      if (dev) stubVercelEnv();
      else vi.stubEnv("VERCEL", undefined);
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
    stubVercelEnv();

    const nuxt = await setupModule({ dev: false });

    expect(addEveVercelServices).toHaveBeenCalledOnce();
    expect(nuxt.options.nitro.vercel).toBeUndefined();
  });
});
