import { resolveHostProductionOrigin } from "#framework/production-origin.js";
import { EVE_ROUTE_PREFIX } from "#protocol/routes.js";
import {
  extractRawRequestPathname,
  hasUnsafeEveRoutePath,
  hasUnsafeEveRoutePrefixPath,
  hasUnsafePublicEveRoutePath,
  joinEveRoutePath,
  normalizePublicEveRoutePath,
} from "#shared/eve-route-path.js";

const EVE_SVELTEKIT_PRODUCTION_ORIGIN_ENV = "EVE_SVELTEKIT_PRODUCTION_ORIGIN";
const EVE_SVELTEKIT_PRODUCTION_PORT_ENV = "EVE_SVELTEKIT_PRODUCTION_PORT";

/**
 * Subset of a SvelteKit `RequestEvent` the eve hook reads. Kept structural so
 * the hook stays assignable to SvelteKit's `Handle` without eve depending on
 * SvelteKit types.
 */
export interface EveSvelteKitHandleEvent {
  readonly request: Request;
  readonly url: URL;
}

/** SvelteKit's request event and the resolver to call for non-eve routes. */
export interface EveSvelteKitHandleInput<TEvent extends EveSvelteKitHandleEvent> {
  readonly event: TEvent;
  readonly resolve: (event: TEvent) => Response | Promise<Response>;
}

/** Configure a shared upstream or separate upstreams for named eve agents. */
export interface EveSvelteKitHandleOptions {
  /**
   * Origin hosting eve under its public paths (`/eve/v1` or
   * `/eve/<name>/v1`). Defaults to `EVE_SVELTEKIT_PRODUCTION_ORIGIN`, then to
   * `http://127.0.0.1:${EVE_SVELTEKIT_PRODUCTION_PORT ?? 4274}`.
   * Ignored when `agents` is set.
   */
  readonly origin?: string;
  /**
   * Named agent servers for an `agents/` workspace. Each server serves
   * `/eve/v1`; the hook mounts it at `/eve/<name>/v1`. Only these agents are
   * forwarded when set. No agent files are needed in the deployed frontend.
   * Omit this when `origin` hosts all agents under their public paths.
   */
  readonly agents?: Readonly<Record<string, string>>;
}

type ResolvedSvelteKitTarget =
  | { readonly kind: "passthrough" }
  | { readonly kind: "reject" }
  | { readonly kind: "proxy"; readonly target: URL };

function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function resolveSafeUpstreamUrl(
  targetPathname: string,
  origin: string,
  expectedPrefix: string,
): ResolvedSvelteKitTarget {
  const upstreamOrigin = new URL(origin);
  const target = new URL(targetPathname, upstreamOrigin);
  if (
    target.origin !== upstreamOrigin.origin ||
    !matchesPrefix(target.pathname, expectedPrefix) ||
    !matchesPrefix(normalizePublicEveRoutePath(target.pathname), EVE_ROUTE_PREFIX) ||
    hasUnsafeEveRoutePath(target.pathname)
  ) {
    return { kind: "reject" };
  }
  return { kind: "proxy", target };
}

function resolveTarget(
  urlPathname: string,
  rawRequestPathname: string,
  options: EveSvelteKitHandleOptions,
): ResolvedSvelteKitTarget {
  if (options.agents !== undefined) {
    for (const [name, origin] of Object.entries(options.agents)) {
      const prefix = joinEveRoutePath(`/eve/${name}`, EVE_ROUTE_PREFIX);
      if (
        hasUnsafeEveRoutePrefixPath(urlPathname, prefix) ||
        hasUnsafeEveRoutePrefixPath(rawRequestPathname, prefix)
      ) {
        return { kind: "reject" };
      }
      if (matchesPrefix(urlPathname, prefix)) {
        if (hasUnsafeEveRoutePath(urlPathname) || hasUnsafeEveRoutePath(rawRequestPathname)) {
          return { kind: "reject" };
        }
        return resolveSafeUpstreamUrl(
          `${EVE_ROUTE_PREFIX}${urlPathname.slice(prefix.length)}`,
          origin,
          EVE_ROUTE_PREFIX,
        );
      }
    }
    return { kind: "passthrough" };
  }
  if (hasUnsafePublicEveRoutePath(urlPathname) || hasUnsafePublicEveRoutePath(rawRequestPathname)) {
    return { kind: "reject" };
  }
  const normalized = normalizePublicEveRoutePath(urlPathname);
  if (matchesPrefix(normalized, EVE_ROUTE_PREFIX)) {
    if (hasUnsafeEveRoutePath(urlPathname) || hasUnsafeEveRoutePath(rawRequestPathname)) {
      return { kind: "reject" };
    }
    const matchedPrefix = urlPathname.slice(
      0,
      urlPathname.length - normalized.length + EVE_ROUTE_PREFIX.length,
    );
    const origin =
      options.origin ??
      resolveHostProductionOrigin({
        originEnv: EVE_SVELTEKIT_PRODUCTION_ORIGIN_ENV,
        portEnv: EVE_SVELTEKIT_PRODUCTION_PORT_ENV,
      }).origin;
    return resolveSafeUpstreamUrl(urlPathname, origin, matchedPrefix);
  }
  return { kind: "passthrough" };
}

function createProxyHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of (headers.get("connection") ?? "").split(",")) {
    if (name.trim()) headers.delete(name.trim());
  }
  for (const name of [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]) {
    headers.delete(name);
  }
  return headers;
}

function createForwardedRequest(request: Request, target: URL): Request {
  const headers = createProxyHeaders(request.headers);
  headers.delete("host");

  return new Request(target, {
    body: request.body,
    duplex: "half",
    headers,
    method: request.method,
    redirect: "manual",
    signal: request.signal,
  } as RequestInit & { duplex: "half" });
}

/**
 * SvelteKit `handle` hook that forwards eve transport requests (`/eve/v1/**`
 * or `/eve/<name>/v1/**`) from the app's origin in production.
 * Start and manage the upstream eve servers separately.
 *
 * Use it when the SvelteKit app does not deploy to Vercel, where eve routes
 * are served by a sibling Vercel service instead. In development the Vite
 * plugin proxies the same routes before SvelteKit sees them.
 *
 * ```ts
 * // src/hooks.server.ts
 * import { createEveHandle } from "eve/sveltekit";
 *
 * export const handle = createEveHandle();
 * ```
 */
export function createEveHandle(options: EveSvelteKitHandleOptions = {}) {
  return async <TEvent extends EveSvelteKitHandleEvent>(
    input: EveSvelteKitHandleInput<TEvent>,
  ): Promise<Response> => {
    const rawRequestPathname = extractRawRequestPathname(input.event.request.url);
    const resolved = resolveTarget(input.event.url.pathname, rawRequestPathname, options);
    if (resolved.kind === "passthrough") {
      return await input.resolve(input.event);
    }
    if (resolved.kind === "reject") {
      return new Response(null, { status: 404 });
    }
    const { target } = resolved;
    target.search = input.event.url.search;

    const upstream = await fetch(createForwardedRequest(input.event.request, target));
    const headers = createProxyHeaders(upstream.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(upstream.body, {
      headers,
      status: upstream.status,
      statusText: upstream.statusText,
    });
  };
}
