import { extractRawRequestPathname, hasUnsafePublicEveRoutePath } from "#shared/eve-route-path.js";

interface NitroH3V1Event {
  readonly node?: {
    readonly req?: {
      readonly originalUrl?: string;
      readonly url?: string;
    };
  };
  readonly path?: string;
}

interface NitroH3V1StackLayer {
  readonly handler?: unknown;
  readonly route?: string;
}

interface NitroH3V1App {
  readonly stack?: unknown[];
  use?: (handler: (event: NitroH3V1Event) => Response | undefined) => void;
}

interface NitroH3V2Event {
  readonly node?: {
    readonly req?: {
      readonly originalUrl?: string;
      readonly url?: string;
    };
  };
  readonly req?: { readonly url?: string };
  readonly url?: { readonly pathname?: string };
}

type NitroH3V2Middleware = (event: NitroH3V2Event, next: () => unknown) => unknown;

interface NitroH3V2App {
  "~composed"?: unknown;
  "~dispatch"?: unknown;
  "~middleware"?: unknown[];
}

interface NitroFetchRequest {
  readonly runtime?: {
    readonly node?: {
      readonly req?: {
        readonly originalUrl?: string;
        readonly url?: string;
      };
    };
  };
  readonly url?: string;
}

export interface EveNuxtNitroApp {
  fetch?: (request: Request) => Response | Promise<Response>;
  readonly h3?: NitroH3V2App;
  readonly h3App?: NitroH3V1App;
  readonly router?: { readonly handler?: unknown };
}

function normalizeBaseUrl(value: string | undefined): string {
  if (value === undefined) return "";
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "/") return "";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, "");
}

function resolveRouterBaseUrl(nitroApp: EveNuxtNitroApp): string | undefined {
  const stack = nitroApp.h3App?.stack;
  const routerHandler = nitroApp.router?.handler;
  if (!Array.isArray(stack) || routerHandler === undefined) {
    return undefined;
  }
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const layer = stack[index] as NitroH3V1StackLayer | undefined;
    if (
      typeof layer === "object" &&
      layer !== null &&
      layer.handler === routerHandler &&
      typeof layer.route === "string"
    ) {
      return layer.route;
    }
  }
  return undefined;
}

function resolveBaseUrl(nitroApp: EveNuxtNitroApp): string {
  const envBaseUrl =
    globalThis.process?.env?.NITRO_APP_BASE_URL ?? globalThis.process?.env?.NUXT_APP_BASE_URL;
  if (envBaseUrl !== undefined && envBaseUrl.trim().length > 0) {
    return normalizeBaseUrl(envBaseUrl);
  }
  const routerBaseUrl = resolveRouterBaseUrl(nitroApp);
  if (routerBaseUrl !== undefined) {
    return normalizeBaseUrl(routerBaseUrl);
  }
  const metaBaseUrl = (import.meta as ImportMeta & { readonly baseURL?: unknown }).baseURL;
  return normalizeBaseUrl(typeof metaBaseUrl === "string" ? metaBaseUrl : undefined);
}

function isUnsafeEvent(candidates: readonly (string | undefined)[], baseUrl: string): boolean {
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const raw = extractRawRequestPathname(candidate);
    if (hasUnsafePublicEveRoutePath(raw)) {
      return true;
    }
    if (baseUrl.length > 0 && raw.startsWith(`${baseUrl}/`)) {
      if (hasUnsafePublicEveRoutePath(raw.slice(baseUrl.length))) {
        return true;
      }
    }
  }
  return false;
}

function extractFetchRequestCandidates(request: unknown): readonly (string | undefined)[] {
  if (typeof request === "string") {
    return [request];
  }
  if (request instanceof URL) {
    return [request.href];
  }
  if (typeof request === "object" && request !== null) {
    const req = request as NitroFetchRequest;
    return [req.runtime?.node?.req?.originalUrl, req.runtime?.node?.req?.url, req.url];
  }
  return [];
}

export default function eveRoutePathGuardPlugin(nitroApp: EveNuxtNitroApp): void {
  const baseUrl = resolveBaseUrl(nitroApp);

  if (
    nitroApp.h3App !== undefined &&
    Array.isArray(nitroApp.h3App.stack) &&
    typeof nitroApp.h3App.use === "function"
  ) {
    nitroApp.h3App.use((event) => {
      if (
        isUnsafeEvent([event.node?.req?.originalUrl, event.node?.req?.url, event.path], baseUrl)
      ) {
        return new Response(null, { status: 404 });
      }
      return undefined;
    });
    const guardLayer = nitroApp.h3App.stack.pop();
    if (guardLayer !== undefined) {
      nitroApp.h3App.stack.unshift(guardLayer);
    }
    return;
  }

  if (nitroApp.h3 !== undefined && Array.isArray(nitroApp.h3["~middleware"])) {
    const guard: NitroH3V2Middleware = (event, next) => {
      if (
        isUnsafeEvent(
          [event.node?.req?.originalUrl, event.node?.req?.url, event.req?.url, event.url?.pathname],
          baseUrl,
        )
      ) {
        return new Response(null, { status: 404 });
      }
      return next();
    };
    nitroApp.h3["~middleware"].unshift(guard);
    nitroApp.h3["~dispatch"] = undefined;
    nitroApp.h3["~composed"] = undefined;
    return;
  }

  if (typeof nitroApp.fetch === "function") {
    const originalFetch = nitroApp.fetch.bind(nitroApp);
    nitroApp.fetch = (request: Request) => {
      if (isUnsafeEvent(extractFetchRequestCandidates(request), baseUrl)) {
        return new Response(null, { status: 404 });
      }
      return originalFetch(request);
    };
    return;
  }

  throw new Error(
    "eve Nitro route path guard could not attach to nitroApp: expected Nitro 2 h3App.stack, Nitro 3 h3['~middleware'], or nitroApp.fetch.",
  );
}
