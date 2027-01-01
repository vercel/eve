import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { cp, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Plugin, PluginOption, ProxyOptions, UserConfig, ViteBuilder } from "vite";

import { isVercelEnvironment } from "#shared/vercel-environment.js";
import { escapeRegex } from "#internal/bundler/filters.js";
import { stampDevelopmentProxyPeerHeader } from "#internal/http/dev-client-address.js";
import {
  parseVercelServicesConfig,
  type VercelServicesConfig,
} from "#framework/adapters/vercel/vercel-services-config.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import {
  hasUnsafeEveRoutePath,
  hasUnsafeEveRoutePrefixPath,
  joinEveRoutePath,
  normalizePublicEveRoutePath,
} from "#shared/eve-route-path.js";
import {
  addEveVercelServices,
  eveStateFsDeny,
  readEveBaseUrlOrigin,
  resolveEveAgentDevServer,
  resolveEveAgents,
  type EveFrameworkAgent,
} from "#framework/eve-integration.js";
import { resolveDevServerTimeout, type EveFrameworkHost } from "#framework/eve-server.js";
import { readOptionalFile } from "#shared/read-optional-file.js";

const spawnedDevServers = new Map<string, ChildProcess>();

/**
 * Options for eve's Vite plugins.
 */
export interface EveVitePluginOptions {
  /**
   * Maximum time in milliseconds to wait for each eve development server to
   * start, including waiting for another Vite process to start it. Defaults
   * to 180000 (three minutes).
   */
  readonly devServerTimeoutMs?: number;
  /**
   * Path to the eve project root, relative to the Vite root unless absolute.
   * The root may contain one `agent/` or an `agents/` workspace. Defaults to
   * the Vite root.
   */
  readonly eveRoot?: string;
  /**
   * Command that builds each eve agent inside its generated Vercel service.
   * Defaults to running the installed eve binary from the agent root
   * (`node <path-to>/eve/bin/eve.js build`).
   */
  readonly eveBuildCommand?: string;
}

type NitroUserConfig = UserConfig & {
  readonly nitro?: {
    readonly routeRules?: Record<string, { readonly proxy: string }>;
  };
};

interface EveNitroModule {
  readonly name: string;
  setup(nitro: {
    readonly options: {
      plugins?: string[];
      routeRules?: Record<string, { readonly proxy?: unknown }>;
      vercel?: { config?: VercelServicesConfig; [key: string]: unknown };
    };
  }): Promise<void>;
}

function resolveNitroRoutePathGuardPluginPath(): string {
  const pluginExtension = extname(fileURLToPath(import.meta.url));
  return fileURLToPath(
    new URL(`./adapters/nuxt/route-path-guard-plugin${pluginExtension}`, import.meta.url),
  );
}

function hasProxyRouteRule(
  routeRules: Record<string, { readonly proxy?: unknown }> | undefined,
): boolean {
  if (routeRules === undefined) return false;
  return Object.values(routeRules).some(
    (rule) =>
      rule !== null && typeof rule === "object" && rule.proxy !== undefined && rule.proxy !== false,
  );
}

function isWithin(path: string, directory: string): boolean {
  const pathFromDirectory = relative(directory, path);
  return (
    pathFromDirectory !== ".." &&
    !pathFromDirectory.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromDirectory)
  );
}

function flattenPlugins(options: readonly PluginOption[]): Plugin[] {
  const plugins: Plugin[] = [];
  for (const option of options) {
    if (Array.isArray(option)) {
      plugins.push(...flattenPlugins(option));
    } else if (option !== null && typeof option === "object" && "name" in option) {
      plugins.push(option as Plugin);
    }
  }
  return plugins;
}

function isUnsafeEveProxyRequest(url: string, publicPrefixes: readonly string[]): boolean {
  for (const prefix of publicPrefixes) {
    if (hasUnsafeEveRoutePrefixPath(url, prefix)) {
      return true;
    }
  }
  return false;
}

function attachViteRoutePathGuard(
  server: {
    readonly middlewares: {
      use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void): unknown;
    };
  },
  publicPrefixes: readonly string[],
): void {
  server.middlewares.use((req, res, next) => {
    if (req.url !== undefined && isUnsafeEveProxyRequest(req.url, publicPrefixes)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    next();
  });
}

function attachViteDevelopmentProxyPeer(
  server: {
    readonly httpServer: EventEmitter | null;
    readonly middlewares: {
      use(fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void): unknown;
    };
  },
  publicPrefixes: readonly string[],
): void {
  server.middlewares.use((req, res, next) => {
    if (req.url !== undefined && isUnsafeEveProxyRequest(req.url, publicPrefixes)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    stampDevelopmentProxyPeerHeader(req);
    next();
  });
  server.httpServer?.prependListener("upgrade", (req: IncomingMessage) => {
    stampDevelopmentProxyPeerHeader(req);
  });
}

export function createEveVitePlugin(input: {
  readonly host: EveFrameworkHost;
  readonly nitroOnly?: boolean;
  readonly options: EveVitePluginOptions;
  readonly adapterWritesVercelOutput?: boolean;
}): Plugin & { readonly nitro: EveNitroModule } {
  const { adapterWritesVercelOutput, host, nitroOnly, options } = input;
  const devServerTimeoutMs = resolveDevServerTimeout(options.devServerTimeoutMs, host);
  const isVercel = isVercelEnvironment();
  let viteRoot: string;
  let projectRoot: string;
  let agents: readonly EveFrameworkAgent[];
  let devProxyPrefixes: readonly string[] = [];
  let hasDevProxy = false;
  let isPreview = false;
  let isVercelBuild = false;
  let nitroModuleInstalled = false;
  let nitroServesPreview = false;

  function serverRenderedError(found: string, staticFix = ""): Error {
    return new Error(
      `The eve ${host.label} plugin found ${found} and no .vercel/output from a framework or adapter, so it cannot deploy this app to Vercel. ${staticFix}A server-rendered app needs nitro() from "nitro/vite" (with the nitro package installed) or an adapter that writes .vercel/output during vite build. You can also compose eve in vercel.ts with withEve from "eve/vercel".`,
    );
  }

  async function writeStaticVercelOutput(builder: ViteBuilder): Promise<VercelServicesConfig> {
    if (builder.config.build.ssr) {
      throw serverRenderedError("an SSR build (vite build --ssr)");
    }
    const client = builder.environments.client ?? builder;
    const clientOutDir = resolve(viteRoot, client.config.build.outDir);
    if ((await readOptionalFile(join(clientOutDir, "index.html"))) === undefined) {
      throw serverRenderedError(
        `no root index.html in ${clientOutDir}`,
        "A static app must build index.html into build.outDir. ",
      );
    }
    const base = builder.config.base.startsWith("/") ? builder.config.base : "/";
    const outputRoot = join(viteRoot, ".vercel", "output");
    const staticRoot = join(outputRoot, "static");
    const staticTarget = join(staticRoot, base);
    if (relative(staticTarget, clientOutDir) !== "") {
      if (isWithin(clientOutDir, outputRoot) || isWithin(outputRoot, clientOutDir)) {
        throw new Error(
          `The eve ${host.label} plugin cannot write a static Vercel Build Output because the client build.outDir ${clientOutDir} overlaps ${outputRoot}. Set build.outDir outside .vercel/output, or to exactly ${staticTarget}.`,
        );
      }
      await rm(staticRoot, { force: true, recursive: true });
      await cp(clientOutDir, staticTarget, { recursive: true });
    }
    return {
      routes: [
        { handle: "filesystem" },
        ...(builder.config.appType === "mpa"
          ? []
          : [{ src: `^${escapeRegex(base)}(.*)$`, dest: `${base}index.html` }]),
      ],
      version: 3,
    };
  }

  async function addEveVercelServicesToOutput(builder?: ViteBuilder): Promise<void> {
    const outputConfigPath = join(viteRoot, ".vercel", "output", "config.json");
    const staticOutputMarkerPath = join(viteRoot, ".vercel", "eve-static-output.json");
    let wroteStaticOutput = false;
    const config = await addEveVercelServices(
      async () => {
        const source = await readOptionalFile(outputConfigPath);
        const ownsOutput =
          builder !== undefined && source === (await readOptionalFile(staticOutputMarkerPath));
        if (source !== undefined && !ownsOutput) {
          return parseVercelServicesConfig(JSON.parse(source), outputConfigPath);
        }
        if (builder === undefined) {
          throw new Error(
            `The eve ${host.label} plugin found no Vercel Build Output at ${outputConfigPath} after the build. Use a framework or adapter that writes .vercel/output during vite build, or compose eve in vercel.ts with withEve from "eve/vercel".`,
          );
        }
        wroteStaticOutput = true;
        return await writeStaticVercelOutput(builder);
      },
      {
        agents,
        eveBuildCommand: options.eveBuildCommand,
        host,
        hostRoot: viteRoot,
      },
    );
    if (config !== undefined) {
      const source = `${JSON.stringify(config, null, 2)}\n`;
      await writeFile(outputConfigPath, source);
      if (wroteStaticOutput) {
        await writeFile(staticOutputMarkerPath, source);
      }
    }
  }

  const plugin: ReturnType<typeof createEveVitePlugin> = {
    name: `eve:${host.slug}`,
    enforce: "post",
    nitro: {
      name: "eve",
      async setup(nitro) {
        nitroModuleInstalled = true;
        if (!isVercelBuild) {
          if (hasDevProxy || hasProxyRouteRule(nitro.options.routeRules)) {
            const guardPluginPath = resolveNitroRoutePathGuardPluginPath();
            const plugins = nitro.options.plugins ?? [];
            if (!plugins.includes(guardPluginPath)) {
              plugins.push(guardPluginPath);
              nitro.options.plugins = plugins;
            }
          }
          return;
        }
        const config = await addEveVercelServices(async () => nitro.options.vercel?.config ?? {}, {
          agents,
          eveBuildCommand: options.eveBuildCommand,
          host,
          hostRoot: viteRoot,
        });
        if (config !== undefined) {
          nitro.options.vercel = { ...nitro.options.vercel, config };
        }
      },
    },
    config: {
      order: "pre",
      async handler(config, env): Promise<NitroUserConfig> {
        viteRoot = resolve(config.root ?? "");
        projectRoot = resolve(viteRoot, options.eveRoot ?? "");
        isPreview = env.isPreview === true;
        nitroServesPreview =
          isPreview &&
          flattenPlugins(config.plugins ?? []).some((plugin) => plugin.name === "nitro:preview");
        isVercelBuild = env.command === "build" && isVercel;
        if (env.command !== "serve") {
          agents = isVercelBuild ? await resolveEveAgents(projectRoot) : [];
          return {};
        }
        const configuredOrigin = readEveBaseUrlOrigin();
        agents =
          configuredOrigin === undefined
            ? await resolveEveAgents(projectRoot)
            : [{ appRoot: projectRoot, publicRoutePrefix: "" }];
        devProxyPrefixes = agents.map((agent) =>
          joinEveRoutePath(agent.publicRoutePrefix, EVE_ROUTE_PREFIX),
        );
        if (nitroServesPreview || (isPreview && nitroOnly)) {
          return {};
        }

        const origins = await Promise.all(
          agents.map(async (agent) => {
            const handle = await resolveEveAgentDevServer(agent, host, devServerTimeoutMs);
            if (handle.process !== undefined) {
              spawnedDevServers.set(agent.appRoot, handle.process);
            }
            return handle.origin;
          }),
        );
        const proxy: Record<string, ProxyOptions> = {};
        const routeRules: Record<string, { readonly proxy: string }> = {};
        hasDevProxy = agents.length > 0;
        for (const [index, publicPrefix] of devProxyPrefixes.entries()) {
          const origin = origins[index];
          const proxyKey = `^${escapeRegex(publicPrefix)}(?:/|\\?|$)`;
          proxy[proxyKey] = {
            bypass(req) {
              if (req.url !== undefined && hasUnsafeEveRoutePath(req.url)) {
                return false;
              }
              return undefined;
            },
            changeOrigin: true,
            rewrite: normalizePublicEveRoutePath,
            target: origin,
          };
          routeRules[`${publicPrefix}/**`] = {
            proxy: `${origin}${EVE_ROUTE_PREFIX}/**`,
          };
        }

        if (isPreview) {
          return { preview: { proxy } };
        }
        return {
          nitro: { routeRules },
          server: { fs: { deny: eveStateFsDeny(config.server?.fs?.deny) }, proxy },
        };
      },
    },
    configureServer: {
      order: "pre",
      handler(server) {
        if (hasDevProxy) {
          attachViteDevelopmentProxyPeer(server, devProxyPrefixes);
        }
      },
    },
    configurePreviewServer: {
      order: "pre",
      handler(server) {
        if (hasDevProxy) {
          attachViteDevelopmentProxyPeer(server, devProxyPrefixes);
        } else if (
          (nitroServesPreview || (isPreview && nitroOnly)) &&
          devProxyPrefixes.length > 0
        ) {
          attachViteRoutePathGuard(server, devProxyPrefixes);
        }
      },
    },
    configResolved() {
      if (nitroOnly && !isPreview && !nitroModuleInstalled) {
        throw new Error(
          `The eve ${host.label} plugin needs the Nitro Vite plugin. Install "nitro" and add nitro() from "nitro/vite" to the plugins in vite.config.ts.`,
        );
      }
    },
    closeServer({ reason }) {
      if (reason === "close") {
        for (const agent of agents) {
          spawnedDevServers.get(agent.appRoot)?.kill();
          spawnedDevServers.delete(agent.appRoot);
        }
      }
    },
  };
  if (isVercel) {
    plugin.buildApp = {
      order: "post",
      async handler(builder: ViteBuilder) {
        if (nitroModuleInstalled) {
          return;
        }
        for (const environment of Object.values(builder.environments)) {
          if (!environment.isBuilt) {
            await builder.build(environment);
          }
        }
        await addEveVercelServicesToOutput(adapterWritesVercelOutput ? undefined : builder);
      },
    };
  }
  return plugin;
}
