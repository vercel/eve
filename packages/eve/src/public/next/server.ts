import { Server as HttpServer, type IncomingMessage } from "node:http";
import { Server as HttpsServer } from "node:https";

import {
  isEveDevHttpServer,
  matchesEveRoutePrefix,
  stampDevelopmentProxyPeerHeader,
} from "#internal/nitro/dev-client-address.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import { eveGlobal } from "#shared/eve-global.js";
import {
  resolveSharedEveDevServer,
  startEveProductionServer,
  type EveFrameworkHost,
  type EveProcessHandle,
} from "#shared/framework-eve-server.js";

const EVE_BASE_URL_ENV = "EVE_BASE_URL";
export const NEXT_PHASE_PRODUCTION_BUILD = "phase-production-build";
export const NEXT_PHASE_PRODUCTION_SERVER = "phase-production-server";
export const EVE_NEXT_HOST: EveFrameworkHost = { label: "Next.js", slug: "next" };

interface EveNextGlobalState {
  readonly servers: Map<string, Promise<EveProcessHandle>>;
}

function getGlobalState(): EveNextGlobalState {
  return eveGlobal("eve.next.state", () => ({ servers: new Map() }));
}

function readEveBaseUrlEnvironment(): string | undefined {
  const configuredUrl = process.env[EVE_BASE_URL_ENV];

  if (configuredUrl === undefined || configuredUrl.trim().length === 0) {
    return undefined;
  }

  return new URL(configuredUrl).origin;
}

export async function ensureEveProductionServer(input: {
  readonly appRoot: string;
  readonly origin: string;
}): Promise<void> {
  const state = getGlobalState();
  const key = `production:${input.appRoot}:${input.origin}`;
  let server = state.servers.get(key);
  if (server === undefined) {
    server = startEveProductionServer({
      appRoot: input.appRoot,
      host: EVE_NEXT_HOST,
      origin: input.origin,
      portRetryHint: "set EVE_NEXT_PRODUCTION_PORT to another port",
    }).catch((error: unknown) => {
      state.servers.delete(key);
      throw error;
    });
    state.servers.set(key, server);
  }
  await server;
}

function installNextDevelopmentProxyPeerHook(eveRoutePrefix: string): void {
  const prefixes = eveGlobal("eve.next.devProxyRoutePrefixes", () => new Set<string>());
  prefixes.add(eveRoutePrefix);
  eveGlobal("eve.next.devProxyPeerHook", () => {
    for (const prototype of [HttpServer.prototype, HttpsServer.prototype]) {
      const emit = prototype.emit;
      prototype.emit = function emitWithEveDevelopmentProxyPeer(
        this: HttpServer,
        event: string | symbol,
        ...args: unknown[]
      ): boolean {
        if ((event === "request" || event === "upgrade") && !isEveDevHttpServer(this)) {
          const req = args[0] as IncomingMessage;
          if (matchesEveRoutePrefix(req.url, prefixes)) {
            stampDevelopmentProxyPeerHeader(req);
          }
        }
        return emit.call(this, event, ...args);
      } as typeof prototype.emit;
    }
    return true;
  });
}

export async function resolveEveDestinationPrefix(input: {
  readonly appRoot: string;
  readonly devServerTimeoutMs?: number;
  readonly eveRoutePrefix?: string;
  readonly logLabel?: string;
  readonly productionDestinationPrefix: string;
  readonly workspaceAgentName?: string;
}): Promise<string> {
  if (process.env.NODE_ENV === "production") {
    return input.productionDestinationPrefix;
  }

  const eveRoutePrefix = input.eveRoutePrefix ?? EVE_ROUTE_PREFIX;
  const configuredEveBaseUrl = readEveBaseUrlEnvironment();
  if (configuredEveBaseUrl !== undefined) {
    installNextDevelopmentProxyPeerHook(eveRoutePrefix);
    return configuredEveBaseUrl;
  }

  if (process.env.NODE_ENV !== "development") {
    return input.productionDestinationPrefix;
  }

  const state = getGlobalState();
  const key = `dev:${input.appRoot}`;
  let server = state.servers.get(key);

  if (server === undefined) {
    server = resolveSharedEveDevServer({
      appRoot: input.appRoot,
      host: EVE_NEXT_HOST,
      logLabel: input.logLabel,
      timeoutMs: input.devServerTimeoutMs,
      workspaceAgentName: input.workspaceAgentName,
    }).catch((error) => {
      state.servers.delete(key);
      throw error;
    });
    state.servers.set(key, server);
  }

  const origin = (await server).origin;
  installNextDevelopmentProxyPeerHook(eveRoutePrefix);
  return origin;
}
