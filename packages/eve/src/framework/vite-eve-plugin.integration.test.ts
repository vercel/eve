import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppType, ConfigEnv, Plugin, PreviewServer, UserConfig } from "vite";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import type { VercelServicesConfig } from "#framework/adapters/vercel/vercel-services-config.js";
import { resolveSharedEveDevServer } from "#framework/eve-server.js";
import { EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE } from "#shared/eve-route-path.js";

import { createEveVitePlugin } from "./vite-eve-plugin.js";

vi.mock("#framework/eve-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#framework/eve-server.js")>()),
  resolveSharedEveDevServer: vi.fn(async () => ({ origin: "http://127.0.0.1:49152" })),
}));

const resolveSharedEveDevServerMock = vi.mocked(resolveSharedEveDevServer);
const createTemporaryDirectory = useTemporaryDirectories();

const host = { label: "Test", slug: "test" };
const serveEnv: ConfigEnv = { command: "serve", mode: "development" };
const previewEnv: ConfigEnv = { command: "serve", isPreview: true, mode: "production" };
const buildEnv: ConfigEnv = { command: "build", mode: "production" };

type EveVitePlugin = Plugin & {
  nitro: {
    setup(nitro: {
      options: {
        plugins?: string[];
        routeRules?: Record<string, { readonly proxy?: unknown }>;
        vercel?: { config?: VercelServicesConfig };
      };
    }): Promise<void>;
  };
};

async function createAgentProject(): Promise<string> {
  const root = await createTemporaryDirectory("eve-vite-plugin-");
  await mkdir(join(root, "agent"), { recursive: true });
  return root;
}

async function runConfig(
  plugin: Plugin,
  root: string,
  env: ConfigEnv,
  plugins: UserConfig["plugins"] = [],
): Promise<UserConfig> {
  const config = plugin.config as {
    handler: (config: UserConfig, env: ConfigEnv) => Promise<UserConfig>;
  };
  return await config.handler({ plugins, root }, env);
}

async function runConfigResolved(plugin: Plugin): Promise<void> {
  (plugin.configResolved as () => void)();
}

async function writeClientBuild(
  root: string,
  files: Record<string, string>,
  outDir = "dist",
): Promise<void> {
  await rm(join(root, outDir), { force: true, recursive: true });
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, outDir, path)), { recursive: true });
    await writeFile(join(root, outDir, path), contents);
  }
}

async function buildForVercel(
  root: string,
  build: { appType?: AppType; base?: string; outDir?: string; ssr?: boolean } = {},
): Promise<void> {
  vi.stubEnv("VERCEL", "1");
  const plugin = createEveVitePlugin({ host, options: {} });
  await runConfig(plugin, root, buildEnv);
  const buildApp = plugin.buildApp as {
    handler: (builder: {
      config: { appType: AppType; base: string; build: { outDir: string; ssr: boolean } };
      environments: Record<string, { config: { build: { outDir: string } }; isBuilt: boolean }>;
    }) => Promise<void>;
  };
  const outDir = build.outDir ?? (build.ssr ? "server" : "dist");
  await buildApp.handler({
    config: {
      appType: build.appType ?? "spa",
      base: build.base ?? "/",
      build: { outDir, ssr: build.ssr ?? false },
    },
    environments: {
      [build.ssr ? "ssr" : "client"]: { config: { build: { outDir } }, isBuilt: true },
    },
  });
}

async function buildWithAdapterForVercel(
  root: string,
  isBuilt: boolean,
  adapter: () => Promise<void> = async () => {},
): Promise<void> {
  vi.stubEnv("VERCEL", "1");
  const plugin = createEveVitePlugin({ adapterWritesVercelOutput: true, host, options: {} });
  await runConfig(plugin, root, buildEnv);
  const buildApp = plugin.buildApp as {
    handler: (builder: {
      build(environment: { isBuilt: boolean }): Promise<unknown>;
      environments: Record<string, { isBuilt: boolean }>;
    }) => Promise<void>;
  };
  const ssr = { isBuilt };
  await buildApp.handler({
    async build(environment) {
      environment.isBuilt = true;
      await adapter();
    },
    environments: { ssr },
  });
  expect(ssr.isBuilt).toBe(true);
}

async function readOutputRoutes(root: string): Promise<unknown[]> {
  const source = await readFile(join(root, ".vercel", "output", "config.json"), "utf8");
  return (JSON.parse(source) as { routes: unknown[] }).routes;
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("createEveVitePlugin", () => {
  it("prefers EVE_BASE_URL over starting a dev server", async () => {
    vi.stubEnv("EVE_BASE_URL", "https://agent.example.com/root");
    const root = await createAgentProject();

    const result = await runConfig(createEveVitePlugin({ host, options: {} }), root, serveEnv);

    expect(resolveSharedEveDevServerMock).not.toHaveBeenCalled();
    expect(result.server?.proxy).toEqual({
      "^\\/eve\\/v1(?:/|\\?|$)": expect.objectContaining({ target: "https://agent.example.com" }),
    });
  });

  it("names EVE_BASE_URL when it is not an absolute URL", async () => {
    vi.stubEnv("EVE_BASE_URL", "localhost:2000");
    const root = await createAgentProject();

    await expect(
      runConfig(createEveVitePlugin({ host, options: {} }), root, serveEnv),
    ).rejects.toThrow(/EVE_BASE_URL must be an absolute http\(s\) URL/);
    expect(resolveSharedEveDevServerMock).not.toHaveBeenCalled();
  });

  it("proxies to EVE_BASE_URL without local agent files", async () => {
    vi.stubEnv("EVE_BASE_URL", "https://agent.example.com");
    const root = await createTemporaryDirectory("eve-vite-plugin-");

    const result = await runConfig(createEveVitePlugin({ host, options: {} }), root, serveEnv);

    expect(resolveSharedEveDevServerMock).not.toHaveBeenCalled();
    expect(result.server?.proxy?.["^\\/eve\\/v1(?:/|\\?|$)"]).toBeDefined();
  });

  it("enforces a slash boundary on proxy keys and rejects disallowed path segments before proxying", async () => {
    vi.stubEnv("EVE_BASE_URL", "https://agent.example.com");
    const root = await createAgentProject();
    const plugin = createEveVitePlugin({ host, options: {} });
    const result = await runConfig(plugin, root, serveEnv);
    const proxyKey = "^\\/eve\\/v1(?:/|\\?|$)";
    const proxyRegex = new RegExp(proxyKey);
    const proxyEntry = result.server?.proxy?.[proxyKey] as {
      bypass?: (req: { url?: string }, res: undefined, options: unknown) => unknown;
    };

    expect(proxyRegex.test("/eve/v1")).toBe(true);
    expect(proxyRegex.test("/eve/v1?x=1")).toBe(true);
    expect(proxyRegex.test("/eve/v1/session")).toBe(true);
    expect(proxyRegex.test("/eve/v1foo")).toBe(false);
    expect(proxyRegex.test("/eve/v1-docs")).toBe(false);

    for (const unsafe of [
      "/eve/v1/../../secret",
      "/eve/v1/%2e%2e/%2e%2e/secret",
      "/eve/v1/%2e%2e%2fsecret",
      "/eve/v1/..\\..\\secret",
      "/eve/v1/foo%5cbar",
      "/eve/v1/foo%00bar",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
    ]) {
      expect(proxyEntry.bypass?.({ url: unsafe }, undefined, proxyEntry), unsafe).toBe(false);
    }
    for (const safe of [
      "/eve/v1/session",
      "/eve/v1/sessions/a..b",
      "/eve/v1/sessions/.hidden",
      "/eve/v1/connections/extensions%2Fcrm/callback",
    ]) {
      expect(proxyEntry.bypass?.({ url: safe }, undefined, proxyEntry), safe).toBeUndefined();
    }

    const middlewares: ((
      req: { headers: Record<string, string>; url?: string },
      res: { end: () => void; statusCode: number },
      next: () => void,
    ) => void)[] = [];
    const configureServer = plugin.configureServer as {
      handler: (server: {
        httpServer: null;
        middlewares: { use: (fn: (typeof middlewares)[number]) => void };
      }) => void;
    };
    configureServer.handler({
      httpServer: null,
      middlewares: { use: (fn) => middlewares.push(fn) },
    });
    expect(middlewares).toHaveLength(1);
    const guard = middlewares[0]!;

    for (const unsafe of [
      "/eve/v1/../../secret",
      "/eve/v1/%2e%2e/secret",
      "/eve/v1\\..\\secret",
      "/eve/v1%5c..%5csecret",
      "/eve/v1/foo%00bar",
      "/eve/v1/.%09./.%09./secret",
      "/eve/v1/.%0a./secret",
      "/eve/v1/.%0A./secret",
      "/eve/v1/.%0d./secret",
      "/eve/v1/.%0D./secret",
      "/eve/v1/.\t./.\t./secret",
      "/eve/v1/.\r./.\r./secret",
      "/eve/v1/.\n./.\n./secret",
    ]) {
      const next = vi.fn();
      const end = vi.fn();
      const res = { end, statusCode: 200 };
      guard({ headers: {}, url: unsafe }, res, next);
      expect(res.statusCode, unsafe).toBe(404);
      expect(end, unsafe).toHaveBeenCalledOnce();
      expect(next, unsafe).not.toHaveBeenCalled();
    }

    for (const safe of [
      "/eve/v1/sessions/a..b",
      "/eve/v1/sessions/.hidden",
      "/eve/v1-docs/..",
      "/eve/v1foo/..",
      "/hello.txt",
    ]) {
      const next = vi.fn();
      const end = vi.fn();
      const res = { end, statusCode: 200 };
      guard({ headers: {}, url: safe }, res, next);
      expect(next, safe).toHaveBeenCalledOnce();
      expect(end, safe).not.toHaveBeenCalled();
    }
  });

  it("skips agent discovery for builds", async () => {
    const root = await createTemporaryDirectory("eve-vite-plugin-");

    await expect(
      runConfig(createEveVitePlugin({ host, options: {} }), root, buildEnv),
    ).resolves.toEqual({});
  });

  it("passes devServerTimeoutMs to the shared dev server", async () => {
    const root = await createAgentProject();

    await runConfig(
      createEveVitePlugin({ host, options: { devServerTimeoutMs: 5000 } }),
      root,
      serveEnv,
    );

    expect(resolveSharedEveDevServerMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 5000 }),
    );
  });

  it("rejects a non-positive devServerTimeoutMs", () => {
    expect(() => createEveVitePlugin({ host, options: { devServerTimeoutMs: 0 } })).toThrow(
      /Test development server timeout must be a positive number/,
    );
  });

  it("stops a dev server it spawned when Vite closes, but not when Vite restarts", async () => {
    const root = await createAgentProject();
    const child = new ChildProcess();
    const kill = vi.spyOn(child, "kill").mockReturnValue(true);
    resolveSharedEveDevServerMock.mockResolvedValueOnce({
      origin: "http://127.0.0.1:49152",
      process: child,
    });
    const plugin = createEveVitePlugin({ host, options: {} });
    await runConfig(plugin, root, serveEnv);
    const closeServer = plugin.closeServer as (context: { reason: string }) => void;

    closeServer({ reason: "restart" });
    expect(kill).not.toHaveBeenCalled();

    closeServer({ reason: "close" });
    expect(kill).toHaveBeenCalledOnce();
  });

  it("does not start eve for local production preview", async () => {
    const root = await createAgentProject();
    const plugin = createEveVitePlugin({ host, nitroOnly: true, options: {} });

    await expect(runConfig(plugin, root, previewEnv)).resolves.toEqual({});
    expect(resolveSharedEveDevServerMock).not.toHaveBeenCalled();
  });

  it("proxies each workspace member to its own dev server in preview", async () => {
    const root = await createTemporaryDirectory("eve-vite-plugin-");
    await writeFile(join(root, "package.json"), JSON.stringify({ dependencies: { eve: "*" } }));
    await Promise.all([
      mkdir(join(root, "agents", "a", "agent"), { recursive: true }),
      mkdir(join(root, "agents", "b", "agent"), { recursive: true }),
    ]);
    resolveSharedEveDevServerMock
      .mockResolvedValueOnce({ origin: "http://127.0.0.1:1111" })
      .mockResolvedValueOnce({ origin: "http://127.0.0.1:2222" });

    const result = await runConfig(createEveVitePlugin({ host, options: {} }), root, previewEnv);

    expect(resolveSharedEveDevServerMock).toHaveBeenCalledTimes(2);
    expect(result.preview?.proxy).toEqual({
      "^\\/eve\\/a\\/v1(?:/|\\?|$)": expect.objectContaining({ target: "http://127.0.0.1:1111" }),
      "^\\/eve\\/b\\/v1(?:/|\\?|$)": expect.objectContaining({ target: "http://127.0.0.1:2222" }),
    });
  });

  it("fails fast when a Nitro-only host did not install the Nitro plugin", async () => {
    const root = await createAgentProject();
    const plugin = createEveVitePlugin({ host, nitroOnly: true, options: {} });
    await runConfig(plugin, root, buildEnv);

    await expect(runConfigResolved(plugin)).rejects.toThrow(/nitro\(\) from "nitro\/vite"/);
  });

  it("adds nothing to preview when Nitro serves it", async () => {
    const root = await createAgentProject();
    const plugin = createEveVitePlugin({ host, options: {} });

    const result = await runConfig(plugin, root, previewEnv, [{ name: "nitro:preview" }]);

    expect(result).toEqual({});
    expect(resolveSharedEveDevServerMock).not.toHaveBeenCalled();
  });

  it("declares buildApp only for Vercel builds so other plugins can own local builds", () => {
    vi.stubEnv("VERCEL", "");
    expect(createEveVitePlugin({ host, options: {} })).not.toHaveProperty("buildApp");

    vi.stubEnv("VERCEL", "1");
    expect(createEveVitePlugin({ host, options: {} })).toHaveProperty("buildApp.order", "post");
  });

  it("asks for a root index.html or a server adapter when the client build has none", async () => {
    const root = await createAgentProject();
    await writeClientBuild(root, { "assets/entry.js": "" });

    await expect(buildForVercel(root)).rejects.toThrow(
      /no root index\.html in .*dist.*A static app must build index\.html.*nitro\(\) from "nitro\/vite"/,
    );
    expect(existsSync(join(root, ".vercel", "output"))).toBe(false);
  });

  it.each<{ appType: AppType; fallback: boolean }>([
    { appType: "custom", fallback: true },
    { appType: "mpa", fallback: false },
  ])("writes static output for appType $appType with a root index.html", async (row) => {
    const root = await createAgentProject();
    await writeClientBuild(root, { "index.html": "<!doctype html>\n" });

    await buildForVercel(root, { appType: row.appType });

    expect(existsSync(join(root, ".vercel", "output", "static", "index.html"))).toBe(true);
    expect((await readOutputRoutes(root)).at(-1)).toEqual(
      row.fallback ? { dest: "/index.html", src: "^\\/(.*)$" } : { handle: "filesystem" },
    );
  });

  it("mounts the static output and SPA fallback under an absolute base", async () => {
    const root = await createAgentProject();
    await writeClientBuild(root, { "assets/app.js": "", "index.html": "<!doctype html>\n" });

    await buildForVercel(root, { base: "/app/" });

    const staticRoot = join(root, ".vercel", "output", "static");
    expect(existsSync(join(staticRoot, "app", "index.html"))).toBe(true);
    expect(existsSync(join(staticRoot, "app", "assets", "app.js"))).toBe(true);
    expect((await readOutputRoutes(root)).slice(-2)).toEqual([
      { handle: "filesystem" },
      { dest: "/app/index.html", src: "^\\/app\\/(.*)$" },
    ]);
  });

  it("keeps a client build that already lives in the static output", async () => {
    const root = await createAgentProject();
    const outDir = join(".vercel", "output", "static");
    await writeClientBuild(
      root,
      { "assets/app.js": "", "index.html": "<!doctype html>\n" },
      outDir,
    );

    await buildForVercel(root, { outDir });

    expect(await readdir(join(root, outDir, "assets"))).toEqual(["app.js"]);
    expect((await readOutputRoutes(root)).slice(-1)).toEqual([
      { dest: "/index.html", src: "^\\/(.*)$" },
    ]);
  });

  it("refuses a client build nested in the static output", async () => {
    const root = await createAgentProject();
    const outDir = join(".vercel", "output", "static", "client");
    await writeClientBuild(root, { "index.html": "<!doctype html>\n" }, outDir);

    await expect(buildForVercel(root, { outDir })).rejects.toThrow(
      /client build\.outDir .*client overlaps .*Set build\.outDir outside \.vercel\/output/,
    );
    expect(existsSync(join(root, outDir, "index.html"))).toBe(true);
  });

  it("refuses an SSR build whose outDir still holds a client index.html", async () => {
    const root = await createAgentProject();
    await writeClientBuild(root, { "index.html": "<!doctype html>\n" });

    await expect(buildForVercel(root, { outDir: "dist", ssr: true })).rejects.toThrow(
      /found an SSR build \(vite build --ssr\).*nitro\(\) from "nitro\/vite"/,
    );
    expect(existsSync(join(root, ".vercel", "output"))).toBe(false);
  });

  it("regenerates the static output it wrote and leaves adapter output alone", async () => {
    const root = await createAgentProject();
    const staticRoot = join(root, ".vercel", "output", "static");
    await writeClientBuild(root, { "assets/old.js": "", "index.html": "<!doctype html>\n" });
    await buildForVercel(root);

    await expect(buildForVercel(root, { ssr: true })).rejects.toThrow(/found an SSR build/);

    await writeClientBuild(root, { "assets/new.js": "", "index.html": "<!doctype html>\n" });
    await buildForVercel(root);
    expect(await readdir(join(staticRoot, "assets"))).toEqual(["new.js"]);

    await writeFile(
      join(root, ".vercel", "output", "config.json"),
      JSON.stringify({ routes: [{ handle: "filesystem" }], version: 3 }),
    );
    await writeClientBuild(root, { "assets/newer.js": "", "index.html": "<!doctype html>\n" });
    await buildForVercel(root);
    expect(await readdir(join(staticRoot, "assets"))).toEqual(["new.js"]);
    expect(await readOutputRoutes(root)).not.toContainEqual(
      expect.objectContaining({ dest: "/index.html" }),
    );
  });

  it("writes the static output when vercel.json or vercel.ts configures routing", async () => {
    const root = await createAgentProject();
    await writeClientBuild(root, { "index.html": "<!doctype html>\n" });
    await writeFile(
      join(root, "vercel.json"),
      JSON.stringify({
        cleanUrls: true,
        headers: [{ headers: [{ key: "X-Test", value: "1" }], source: "/(.*)" }],
        rewrites: [{ destination: "/index.html", source: "/(.*)" }],
      }),
    );
    await writeFile(join(root, "vercel.ts"), "export default { trailingSlash: true };\n");

    await buildForVercel(root);

    const config = JSON.parse(
      await readFile(join(root, ".vercel", "output", "config.json"), "utf8"),
    ) as { routes: unknown[]; services: Record<string, { framework?: string }> };
    expect(existsSync(join(root, ".vercel", "output", "static", "index.html"))).toBe(true);
    expect(config.routes[0]).toEqual(EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE);
    expect(config.routes[1]).toEqual(expect.objectContaining({ src: "^/eve/v1/(.*)$" }));
    expect(config.services.eve?.framework).toBe("eve");
  });

  it.each([
    { adapterRuns: "in an earlier buildApp hook", isBuilt: true },
    { adapterRuns: "while eve builds the environment", isBuilt: false },
  ])("adds the eve service to adapter output written $adapterRuns", async (row) => {
    const root = await createAgentProject();
    const outputConfigPath = join(root, ".vercel", "output", "config.json");
    const writeAdapterOutput = async () => {
      await mkdir(dirname(outputConfigPath), { recursive: true });
      await writeFile(outputConfigPath, JSON.stringify({ routes: [{ handle: "filesystem" }] }));
    };
    if (row.isBuilt) {
      await writeAdapterOutput();
    }

    await buildWithAdapterForVercel(root, row.isBuilt, writeAdapterOutput);

    expect((await readOutputRoutes(root)).map((route) => (route as { src?: string }).src)).toEqual([
      EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE.src,
      "^/eve/v1/(.*)$",
      undefined,
    ]);
  });

  it("asks for adapter output when the adapter wrote no Vercel Build Output", async () => {
    const root = await createAgentProject();

    await expect(buildWithAdapterForVercel(root, true)).rejects.toThrow(
      /found no Vercel Build Output .* after the build/,
    );
  });

  it("merges the generated eve service into the user's Nitro Vercel config", async () => {
    vi.stubEnv("VERCEL", "1");
    const root = await createAgentProject();
    const plugin = createEveVitePlugin({ host, options: {} }) as EveVitePlugin;
    await runConfig(plugin, root, buildEnv);
    const userConfig: VercelServicesConfig = { routes: [{ src: "/(.*)", dest: "/" }] };
    const options = { vercel: { config: userConfig } };

    await plugin.nitro.setup({ options });

    expect(
      Object.values(options.vercel.config?.services ?? {}).map((service) => service.framework),
    ).toContain("eve");
    expect(options.vercel.config?.routes?.map((route) => route.src)).toEqual([
      EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE.src,
      "^/eve/v1/(.*)$",
      "/(.*)",
    ]);
  });

  it("leaves routing to the user's services config when vercel.json declares services", async () => {
    vi.stubEnv("VERCEL", "1");
    const root = await createAgentProject();
    await writeFile(
      join(root, "vercel.json"),
      JSON.stringify({ services: { web: { framework: "vite", root: "." } } }),
    );
    const plugin = createEveVitePlugin({ host, options: {} }) as EveVitePlugin;
    await runConfig(plugin, root, buildEnv);
    const options: { vercel?: { config?: VercelServicesConfig } } = {};

    await expect(plugin.nitro.setup({ options })).rejects.toThrow(/already defines services/);
    expect(options.vercel).toBeUndefined();
  });

  it("registers the Nitro path guard plugin for nitroOnly hosts in dev and non-Vercel routeRules builds", async () => {
    vi.stubEnv("EVE_BASE_URL", "https://agent.example.com");
    const root = await createAgentProject();
    const devPlugin = createEveVitePlugin({ host, nitroOnly: true, options: {} }) as EveVitePlugin;
    await runConfig(devPlugin, root, serveEnv);

    const devNitroOptions: {
      plugins?: string[];
      routeRules?: Record<string, { readonly proxy?: unknown }>;
    } = {};
    await devPlugin.nitro.setup({ options: devNitroOptions });
    await devPlugin.nitro.setup({ options: devNitroOptions });
    expect(devNitroOptions.plugins).toEqual([
      expect.stringMatching(/route-path-guard-plugin\.(?:ts|js)$/),
    ]);

    const devMiddlewares: ((
      req: { headers: Record<string, string>; url?: string },
      res: { end: () => void; statusCode: number },
      next: () => void,
    ) => void)[] = [];
    const configureServer = devPlugin.configureServer as {
      handler: (server: {
        httpServer: null;
        middlewares: { use: (fn: (typeof devMiddlewares)[number]) => void };
      }) => void;
    };
    configureServer.handler({
      httpServer: null,
      middlewares: { use: (fn) => devMiddlewares.push(fn) },
    });
    expect(devMiddlewares).toHaveLength(1);
    const blockedDevRes = { end: vi.fn(), statusCode: 200 };
    const blockedDevNext = vi.fn();
    devMiddlewares[0]!({ headers: {}, url: "/eve/v1/../../secret" }, blockedDevRes, blockedDevNext);
    expect(blockedDevRes.statusCode).toBe(404);
    expect(blockedDevRes.end).toHaveBeenCalledOnce();
    expect(blockedDevNext).not.toHaveBeenCalled();

    const buildPlugin = createEveVitePlugin({
      host,
      nitroOnly: true,
      options: {},
    }) as EveVitePlugin;
    await runConfig(buildPlugin, root, buildEnv);
    const buildWithoutProxy: {
      plugins?: string[];
      routeRules?: Record<string, { readonly proxy?: unknown }>;
    } = {};
    await buildPlugin.nitro.setup({ options: buildWithoutProxy });
    expect(buildWithoutProxy.plugins).toBeUndefined();

    const buildWithProxy: {
      plugins?: string[];
      routeRules?: Record<string, { readonly proxy?: unknown }>;
    } = {
      routeRules: { "/eve/v1/**": { proxy: "https://agent.example.com/eve/v1/**" } },
    };
    await buildPlugin.nitro.setup({ options: buildWithProxy });
    expect(buildWithProxy.plugins).toEqual([
      expect.stringMatching(/route-path-guard-plugin\.(?:ts|js)$/),
    ]);
  });

  it.each([
    { label: "nitroOnly preview", nitroOnly: true, plugins: [] as UserConfig["plugins"] },
    { label: "nitro:preview", nitroOnly: false, plugins: [{ name: "nitro:preview" }] },
  ])(
    "blocks disallowed eve path segments in preview mode when $label serves preview",
    async (row) => {
      const root = await createAgentProject();
      const plugin = createEveVitePlugin({
        host,
        nitroOnly: row.nitroOnly,
        options: {},
      });
      await expect(runConfig(plugin, root, previewEnv, row.plugins)).resolves.toEqual({});

      const middlewares: ((
        req: { headers: Record<string, string>; url?: string },
        res: { end: () => void; statusCode: number },
        next: () => void,
      ) => void)[] = [];
      const configurePreviewServer = plugin.configurePreviewServer as {
        handler: (
          server: Partial<Omit<PreviewServer, "middlewares">> & {
            middlewares: { use: (fn: (typeof middlewares)[number]) => void };
          },
        ) => void;
      };
      configurePreviewServer.handler({
        middlewares: { use: (fn) => middlewares.push(fn) },
      });
      expect(middlewares).toHaveLength(1);
      const guard = middlewares[0]!;

      for (const unsafe of ["/eve/v1/../../secret", "/eve/v1/%2e%2e/secret", "/eve/v1/foo%5cbar"]) {
        const res = { end: vi.fn(), statusCode: 200 };
        const next = vi.fn();
        guard({ headers: {}, url: unsafe }, res, next);
        expect(res.statusCode, unsafe).toBe(404);
        expect(res.end, unsafe).toHaveBeenCalledOnce();
        expect(next, unsafe).not.toHaveBeenCalled();
      }

      const safeReq: { headers: Record<string, string>; url?: string } = {
        headers: {},
        url: "/eve/v1/health",
      };
      const safeRes = { end: vi.fn(), statusCode: 200 };
      const safeNext = vi.fn();
      guard(safeReq, safeRes, safeNext);
      expect(safeNext).toHaveBeenCalledOnce();
      expect(safeRes.end).not.toHaveBeenCalled();
      expect(safeReq.headers).toEqual({});
    },
  );
});
