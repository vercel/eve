import type { VercelServiceConfig } from "#framework/adapters/vercel/vercel-services-config.js";

/** Identifies a generated eve agent service composed by `withEve`. */
export interface EveVercelAgentServiceContext {
  /** Workspace agent name, or `undefined` for a standalone root agent. */
  readonly name?: string;
  /** Generated Vercel service key, such as `"eve"` or `"eve-support"`. */
  readonly serviceName: string;
}

/**
 * Additional Vercel service configuration merged into a generated eve agent service.
 *
 * Fields owned by `withEve` (`buildCommand`, `devCommand`, `entrypoint`, `framework`, `mount`,
 * `outputDirectory`, `root`, `routePrefix`, and `routes`) cannot be set here.
 */
export interface EveVercelAgentServiceOverrides {
  readonly buildCommand?: never;
  readonly devCommand?: never;
  readonly entrypoint?: never;
  readonly framework?: never;
  readonly mount?: never;
  readonly outputDirectory?: never;
  readonly root?: never;
  readonly routePrefix?: never;
  readonly routes?: never;
  readonly [key: string]: unknown;
}

export const EVE_VERCEL_OWNED_SERVICE_KEYS = [
  "buildCommand",
  "devCommand",
  "entrypoint",
  "framework",
  "mount",
  "outputDirectory",
  "root",
  "routePrefix",
  "routes",
] as const;

const OWNED_SERVICE_KEY_SET: ReadonlySet<string> = new Set(EVE_VERCEL_OWNED_SERVICE_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

export function applyEveServiceOverrides(input: {
  readonly agents: readonly EveVercelAgentServiceContext[];
  readonly serviceOption?:
    | EveVercelAgentServiceOverrides
    | ((agent: EveVercelAgentServiceContext) => EveVercelAgentServiceOverrides | undefined);
  readonly services: Readonly<Record<string, VercelServiceConfig>>;
}): Record<string, VercelServiceConfig> {
  if (
    input.serviceOption !== undefined &&
    typeof input.serviceOption !== "function" &&
    !isPlainObject(input.serviceOption)
  ) {
    throw new Error("withEve options.service must be a plain object or function.");
  }

  const generatedAgentsByServiceName = new Map(
    input.agents.map((agent) => [agent.serviceName, agent]),
  );

  return Object.fromEntries(
    Object.entries(input.services).map(([name, service]) => {
      const agent = generatedAgentsByServiceName.get(name);
      if (agent === undefined) {
        return [name, service];
      }

      const { routePrefix: _routePrefix, ...vercelSourceService } = service;
      if (input.serviceOption === undefined) {
        return [name, vercelSourceService];
      }

      const rawOverrides =
        typeof input.serviceOption === "function"
          ? input.serviceOption(agent)
          : input.serviceOption;
      if (rawOverrides === undefined) {
        return [name, vercelSourceService];
      }
      if (!isPlainObject(rawOverrides)) {
        throw new Error(
          `withEve options.service callback must return a plain object or undefined for generated eve service ${JSON.stringify(agent.serviceName)}.`,
        );
      }

      const sanitizedOverrides: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawOverrides)) {
        if (value === undefined) continue;
        if (OWNED_SERVICE_KEY_SET.has(key)) {
          throw new Error(
            `withEve options.service cannot set ${JSON.stringify(key)} on generated eve service ${JSON.stringify(agent.serviceName)}; withEve owns this field.`,
          );
        }
        sanitizedOverrides[key] = value;
      }

      return [name, { ...sanitizedOverrides, ...vercelSourceService }];
    }),
  );
}
