export const EVE_ROUTE_PREFIX = "/eve/v1";

export const EVE_SESSION_ROUTE_PATH = `${EVE_ROUTE_PREFIX}/session`;

const EVE_NAMED_AGENT_MOUNT_PATTERN = /^\/eve\/[a-z0-9][a-z0-9_-]*$/;
const EVE_NAMED_AGENT_PROTOCOL_PATTERN = /^\/eve\/[a-z0-9][a-z0-9_-]*\/v1$/;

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
