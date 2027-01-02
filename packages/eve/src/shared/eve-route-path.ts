export const EVE_ROUTE_PREFIX = "/eve/v1";

export const EVE_SESSION_ROUTE_PATH = `${EVE_ROUTE_PREFIX}/session`;

const EVE_NAMED_AGENT_MOUNT_PATTERN = /^\/eve\/[a-z0-9][a-z0-9_-]*$/;
const EVE_NAMED_AGENT_PROTOCOL_PATTERN = /^\/eve\/[a-z0-9][a-z0-9_-]*\/v1$/;
const EVE_NAMED_AGENT_PREFIX_HEAD_PATTERN = /^\/eve\/[a-z0-9][a-z0-9_-]*\/v1/;
const UNSAFE_EVE_ROUTE_PATH_PATTERN =
  /(?:\\|%5[cC]|%(?:[01][0-9a-fA-F]|7[fF])|(?:^|\/|%2[fF])(?:\.|%2[eE]){1,2}(?:$|\/|%2[fF]))/;
const EVE_PREFIX_BOUNDARY_PATTERN = /^(?:[/\\]|%5[cC]|%2[fF]|%(?:[01][0-9a-fA-F]|7[fF]))/;

function isAsciiControlCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isAsciiControlCode(value.charCodeAt(index))) return true;
  }
  return false;
}

function escapeRouteRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createEveVercelRoutePathBlockRoute(routePrefix: string = EVE_ROUTE_PREFIX): {
  readonly headers: { readonly "cache-control": "no-store" };
  readonly src: string;
  readonly status: 404;
} {
  const normalized = routePrefix.startsWith("/") ? routePrefix : `/${routePrefix}`;
  const trimmed = trimTrailingSlash(normalized);
  return {
    headers: { "cache-control": "no-store" },
    src: `^${escapeRouteRegexLiteral(trimmed)}/(?:[\\s\\S]*(?:\\\\|%5[cC]|[\\x00-\\x1f\\x7f]|%(?:[01][0-9a-fA-F]|7[fF]))[\\s\\S]*|(?:.*(?:/|%2[fF]))?(?:\\.|%2[eE]){1,2}(?:$|(?:/|%2[fF]).*))$`,
    status: 404,
  };
}

export const EVE_VERCEL_ROUTE_PATH_BLOCK_ROUTE =
  createEveVercelRoutePathBlockRoute(EVE_ROUTE_PREFIX);

export function hasUnsafeEveRoutePath(pathname: string): boolean {
  const path = stripQueryAndHash(pathname);
  return hasAsciiControlChar(path) || UNSAFE_EVE_ROUTE_PATH_PATTERN.test(path);
}

export function extractRawRequestPathname(urlOrPath: string): string {
  const withoutQuery = stripQueryAndHash(urlOrPath);
  if (withoutQuery.startsWith("/")) {
    return withoutQuery;
  }
  const schemeEnd = withoutQuery.indexOf("://");
  if (schemeEnd === -1) {
    return withoutQuery;
  }
  const authorityStart = schemeEnd + 3;
  const slashIndex = withoutQuery.indexOf("/", authorityStart);
  const backslashIndex = withoutQuery.indexOf("\\", authorityStart);
  if (slashIndex === -1 && backslashIndex === -1) {
    return "/";
  }
  if (slashIndex === -1) {
    return withoutQuery.slice(backslashIndex);
  }
  if (backslashIndex === -1) {
    return withoutQuery.slice(slashIndex);
  }
  return withoutQuery.slice(Math.min(slashIndex, backslashIndex));
}

export function hasUnsafeEveRoutePrefixPath(urlOrPath: string, prefix: string): boolean {
  const raw = extractRawRequestPathname(urlOrPath);
  if (!raw.startsWith(prefix)) return false;
  const rest = raw.slice(prefix.length);
  if (
    rest.length === 0 ||
    isAsciiControlCode(rest.charCodeAt(0)) ||
    EVE_PREFIX_BOUNDARY_PATTERN.test(rest)
  ) {
    return hasUnsafeEveRoutePath(raw);
  }
  return false;
}

export function hasUnsafePublicEveRoutePath(urlOrPath: string): boolean {
  const raw = extractRawRequestPathname(urlOrPath);
  if (hasUnsafeEveRoutePrefixPath(raw, EVE_ROUTE_PREFIX)) {
    return true;
  }
  const match = EVE_NAMED_AGENT_PREFIX_HEAD_PATTERN.exec(raw);
  if (match === null) return false;
  return hasUnsafeEveRoutePrefixPath(raw, match[0]);
}

function stripQueryAndHash(pathname: string): string {
  const queryIndex = pathname.indexOf("?");
  const hashIndex = pathname.indexOf("#");
  if (queryIndex === -1 && hashIndex === -1) return pathname;
  if (queryIndex === -1) return pathname.slice(0, hashIndex);
  if (hashIndex === -1) return pathname.slice(0, queryIndex);
  return pathname.slice(0, Math.min(queryIndex, hashIndex));
}

export function joinEveRoutePath(basePath: string, routePath: string): string {
  const base = trimTrailingSlash(basePath);
  const route = routePath.startsWith("/") ? routePath : `/${routePath}`;
  if (route === EVE_ROUTE_PREFIX || route.startsWith(`${EVE_ROUTE_PREFIX}/`)) {
    if (base === EVE_ROUTE_PREFIX) {
      return route;
    }
    if (EVE_NAMED_AGENT_MOUNT_PATTERN.test(base)) {
      return `${base}${route.slice("/eve".length)}`;
    }
    if (EVE_NAMED_AGENT_PROTOCOL_PATTERN.test(base)) {
      return `${base}${route.slice(EVE_ROUTE_PREFIX.length)}`;
    }
  }
  return `${base}${route}`;
}

export function normalizePublicEveRoutePath(path: string): string {
  return path.replace(/^\/eve\/[a-z0-9][a-z0-9_-]*\/v1(?=\/|$)/, EVE_ROUTE_PREFIX);
}

function trimTrailingSlash(value: string): string {
  if (value === "/") return "";
  return value.endsWith("/") ? value.slice(0, -1) : value;
}
