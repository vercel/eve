import { resolve } from "node:path";

import {
  createEvePublicRoute,
  createEveRequestPathRoute,
  createEveServiceName,
  type EveVercelAgentTarget,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import {
  createServiceConfigRecord,
  type VercelRouteConfig,
  type VercelServiceConfig,
  type VercelServicesConfig,
} from "#framework/adapters/vercel/vercel-services-config.js";
import { parseJsonObject, type JsonValue } from "#shared/json.js";

export function resolveServicePrefix(service: VercelServiceConfig | undefined): string | undefined {
  if (typeof service?.routePrefix === "string" && service.routePrefix.trim().length > 0) {
    return service.routePrefix.trim();
  }
  if (typeof service?.mount === "string" && service.mount.trim().length > 0) {
    return service.mount.trim();
  }
  if (
    typeof service?.mount === "object" &&
    typeof service.mount.path === "string" &&
    service.mount.path.trim().length > 0
  ) {
    return service.mount.path.trim();
  }
  return undefined;
}

function parseLegacyServiceCollection(
  value: JsonValue | undefined,
): [string, VercelServiceConfig][] | undefined {
  if (value === undefined) return undefined;
  let entries: [string, JsonValue][];
  try {
    entries = Object.entries(Array.isArray(value) ? value : parseJsonObject(value));
  } catch {
    return undefined;
  }
  return entries.flatMap(([key, entry]) => {
    try {
      const service = parseJsonObject(entry);
      const name = Array.isArray(value) && typeof service.name === "string" ? service.name : key;
      return [[name, service as VercelServiceConfig]];
    } catch {
      return [];
    }
  });
}

function resolveServiceRoot(configRoot: string, service: VercelServiceConfig): string | undefined {
  const root = service.root ?? service.entrypoint;
  return typeof root === "string" && root.trim().length > 0 ? resolve(configRoot, root) : undefined;
}

export function resolveEveServiceByRoot(input: {
  readonly appRoots: readonly string[];
  readonly config: VercelServicesConfig;
  readonly configRoot: string;
}): { prefix: string; namedMount: boolean } | undefined {
  const { config } = input;
  const services =
    parseLegacyServiceCollection(config.experimentalServices) ??
    parseLegacyServiceCollection(config.experimentalServicesV2) ??
    Object.entries(createServiceConfigRecord(config.services));
  const agents = services.filter(([, service]) => service.framework === "eve");
  for (const [name, service] of agents) {
    const prefix = resolveServicePrefix(service);
    if (
      prefix !== undefined &&
      prefix !== "/" &&
      input.appRoots.includes(resolveServiceRoot(input.configRoot, service) ?? "")
    ) {
      const namedMount = agents.length > 1 || name.startsWith("eve-");
      return { prefix, namedMount };
    }
  }
  return undefined;
}

export function findConfiguredEveServiceEntry(
  services: Record<string, VercelServiceConfig>,
  agent: Pick<EveVercelAgentTarget, "name">,
): { readonly name: string; readonly service: VercelServiceConfig } | undefined {
  if (agent.name !== undefined) {
    const name = createEveServiceName(agent.name);
    const service = services[name];
    return service?.framework === "eve" ? { name, service } : undefined;
  }
  const entry = Object.entries(services).find(([, service]) => service.framework === "eve");
  return entry === undefined ? undefined : { name: entry[0], service: entry[1] };
}

export function insertEveServiceRequestPathRoute(
  routes: readonly VercelRouteConfig[] | undefined,
  routeSrc: string,
): readonly VercelRouteConfig[] {
  return [
    createEveRequestPathRoute(routeSrc),
    ...(routes ?? []).filter((route) => route.src !== routeSrc),
  ];
}

function isEveServiceRoute(
  route: VercelRouteConfig,
  serviceName: string,
  routeSrc: string,
): boolean {
  const destination = route.destination;
  return (
    route.src === routeSrc &&
    typeof destination === "object" &&
    destination.type === "service" &&
    destination.service === serviceName
  );
}

export function insertEveServiceRoutes(
  routes: readonly VercelRouteConfig[],
  eveRoutes: readonly { readonly routeSrc: string; readonly serviceName: string }[],
): readonly VercelRouteConfig[] {
  const retained = routes.filter(
    (route) =>
      !eveRoutes.some(({ routeSrc, serviceName }) =>
        isEveServiceRoute(route, serviceName, routeSrc),
      ),
  );
  const generated = eveRoutes.map(({ routeSrc, serviceName }) =>
    createEvePublicRoute(serviceName, routeSrc),
  );
  const filesystemIndex = retained.findIndex((route) => route.handle === "filesystem");
  return filesystemIndex < 0
    ? [...generated, ...retained]
    : [...retained.slice(0, filesystemIndex), ...generated, ...retained.slice(filesystemIndex)];
}
