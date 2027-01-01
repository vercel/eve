import type { ChildProcess } from "node:child_process";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { addImports, addServerPlugin, defineNuxtModule, extendRouteRules } from "@nuxt/kit";

import { isVercelEnvironment } from "#shared/vercel-environment.js";
import { attachDevelopmentProxyPeerHeader } from "#internal/http/dev-client-address.js";
import type { VercelServicesConfig } from "#framework/adapters/vercel/vercel-services-config.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import { EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE, joinEveRoutePath } from "#shared/eve-route-path.js";
import {
  addEveVercelServices,
  eveStateFsDeny,
  normalizeHttpOrigin,
  readEveBaseUrlOrigin,
  resolveEveAgentDevServer,
  resolveEveAgents,
} from "#framework/eve-integration.js";
import { resolveDevServerTimeout, type EveFrameworkHost } from "#framework/eve-server.js";
import { resolveHostProductionOrigin } from "#framework/production-origin.js";

const EVE_NUXT_HOST: EveFrameworkHost = { label: "Nuxt", slug: "nuxt" };
const EVE_NUXT_PRODUCTION_ORIGIN_ENV = "EVE_NUXT_PRODUCTION_ORIGIN";
const EVE_NUXT_PRODUCTION_PORT_ENV = "EVE_NUXT_PRODUCTION_PORT";

/**
 * Options for the eve Nuxt module.
 */
export interface EveNuxtModuleOptions {
  /**
   * Maximum time in milliseconds to wait for each eve development server to
   * start, including waiting for another Nuxt process to start it. Defaults
   * to 180000 (three minutes).
   */
  devServerTimeoutMs?: number;
  /**
   * Path to the eve project root, resolved relative to the Nuxt project root
   * unless absolute. Defaults to the Nuxt project root. The root may contain
   * one `agent/` or an `agents/` workspace.
   */
  eveRoot?: string;
  /**
   * Command that builds each eve agent inside its generated Vercel service.
   * Defaults to running the installed eve binary from the agent root
   * (`node <path-to>/eve/bin/eve.js build`).
   */
  eveBuildCommand?: string;
  /**
   * HTTP(S) origin of a separately deployed eve agent. When set, `/eve/v1/**`
   * routes to that agent and no local agent is built, spawned, or deployed.
   * In dev, `EVE_BASE_URL` takes precedence.
   */
  remote?: string;
}

/** Opaque setup entry consumed by Nuxt. Register it in `modules`, rather than invoking it directly. */
export interface EveNuxtModule {
  (options: EveNuxtModuleOptions, nuxt: object): void;
}

interface NitroVercelConfigHost {
  vercel?: {
    config?: VercelServicesConfig;
    [key: string]: unknown;
  };
}

/**
 * Nuxt module that wires eve agents into a Nuxt app. Register under `modules`
 * (configured via the `eve` config key). It auto-imports the `useEveAgent()`
 * composable and routes eve transport requests to the eve service: a shared
 * dev server spawned on demand in dev, a generated Vercel service on Vercel
 * deployments, and a configured origin/port in non-Vercel production. Set
 * `remote` to route to a separately deployed agent instead. Requires
 * Nuxt >= 4.0.0. Configure via {@link EveNuxtModuleOptions}.
 */
const eveNuxtModule: EveNuxtModule = defineNuxtModule<EveNuxtModuleOptions>({
  meta: {
    name: "eve",
    configKey: "eve",
    compatibility: {
      nuxt: ">=4.0.0",
    },
  },
  defaults: {},
  async setup(options, nuxt) {
    const nuxtRoot = nuxt.options.rootDir;
    const devServerTimeoutMs = resolveDevServerTimeout(options.devServerTimeoutMs, EVE_NUXT_HOST);
    const eveProjectRoot = resolve(nuxtRoot, options.eveRoot ?? "");
    const remote = options.remote?.trim();

    addImports({ name: "useEveAgent", from: "eve/vue" });

    if (nuxt.options.dev) {
      const fs = nuxt.options.vite.server?.fs;
      nuxt.options.vite.server = {
        ...nuxt.options.vite.server,
        fs: { ...fs, deny: [...(fs?.deny ?? []), ...eveStateFsDeny(fs?.deny)] },
      };
    }

    nuxt.options.vite.optimizeDeps = {
      ...nuxt.options.vite.optimizeDeps,
      include: [...(nuxt.options.vite.optimizeDeps?.include ?? []), "eve/vue"],
    };

    if (!nuxt.options.dev && isVercelEnvironment()) {
      const nitro = (nuxt.options as typeof nuxt.options & { nitro: NitroVercelConfigHost }).nitro;
      if (remote) {
        const origin = normalizeHttpOrigin(remote, "eve.remote");
        const config = nitro.vercel?.config;
        nitro.vercel = {
          ...nitro.vercel,
          config: {
            ...config,
            routes: [
              EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE,
              { src: `^${EVE_ROUTE_PREFIX}/(.*)$`, dest: `${origin}${EVE_ROUTE_PREFIX}/$1` },
              ...(config?.routes ?? []),
            ],
          },
        };
        return;
      }

      const config = await addEveVercelServices(async () => nitro.vercel?.config ?? {}, {
        agents: await resolveEveAgents(eveProjectRoot),
        eveBuildCommand: options.eveBuildCommand,
        host: EVE_NUXT_HOST,
        hostRoot: nuxtRoot,
      });
      if (config !== undefined) {
        nitro.vercel = { ...nitro.vercel, config };
      }
      return;
    }

    nuxt.hook("modules:done", async () => {
      const configuredOrigin = !remote || nuxt.options.dev ? readEveBaseUrlOrigin() : undefined;
      const agents = remote
        ? []
        : configuredOrigin === undefined
          ? await resolveEveAgents(eveProjectRoot)
          : [{ appRoot: eveProjectRoot, publicRoutePrefix: "" }];
      if (remote) {
        const origin = configuredOrigin ?? normalizeHttpOrigin(remote, "eve.remote");
        extendRouteRules(`${EVE_ROUTE_PREFIX}/**`, { proxy: `${origin}${EVE_ROUTE_PREFIX}/**` });
      }

      const children: ChildProcess[] = [];
      await Promise.all(
        agents.map(async (agent, index) => {
          const publicPrefix = joinEveRoutePath(agent.publicRoutePrefix, EVE_ROUTE_PREFIX);
          let target: string;
          if (nuxt.options.dev) {
            const handle = await resolveEveAgentDevServer(agent, EVE_NUXT_HOST, devServerTimeoutMs);
            if (handle.process !== undefined) {
              children.push(handle.process);
            }
            target = `${handle.origin}${EVE_ROUTE_PREFIX}`;
          } else {
            const resolved = resolveHostProductionOrigin({
              originEnv: EVE_NUXT_PRODUCTION_ORIGIN_ENV,
              portEnv: EVE_NUXT_PRODUCTION_PORT_ENV,
              portOffset: index,
            });
            target =
              resolved.kind === "configured"
                ? `${resolved.origin}${publicPrefix}`
                : `${resolved.origin}${EVE_ROUTE_PREFIX}`;
          }
          extendRouteRules(`${publicPrefix}/**`, { proxy: `${target}/**` });
        }),
      );
      const hasProxy = Boolean(remote) || agents.length > 0;
      if (hasProxy) {
        const pluginExtension = extname(fileURLToPath(import.meta.url));
        addServerPlugin(
          fileURLToPath(new URL(`./route-path-guard-plugin${pluginExtension}`, import.meta.url)),
        );
      }
      const detachHandlers: (() => void)[] = [];
      const stampDevPeer = nuxt.options.dev && hasProxy;
      if (stampDevPeer) {
        nuxt.hook("listen", (server) => {
          detachHandlers.push(attachDevelopmentProxyPeerHeader(server));
        });
      }
      if (children.length > 0 || stampDevPeer) {
        nuxt.hook("close", () => {
          for (const detach of detachHandlers.splice(0)) {
            detach();
          }
          for (const child of children) {
            if (!child.killed) {
              child.kill();
            }
          }
        });
      }
    });
  },
}) as EveNuxtModule;

export default eveNuxtModule;
