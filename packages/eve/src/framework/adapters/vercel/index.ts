import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { resolveEveProjectContext } from "#internal/project-context.js";
import { writeMultiAgentSummary } from "#internal/vercel-agent-summary.js";
import { assembleEveVercelServices } from "#framework/adapters/vercel/assemble-eve-services.js";
import {
  quoteVercelShellArgument,
  toVercelRelativePath,
} from "#framework/adapters/vercel/build-command.js";
import {
  createEveHomeRouteSrc,
  createEveServiceName,
  createEveServiceRouteSrc,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import {
  applyEveServiceOverrides,
  type EveVercelAgentServiceContext,
  type EveVercelAgentServiceOverrides,
} from "#framework/adapters/vercel/eve-service-overrides.js";
import {
  createServiceConfigRecord,
  type VercelServicesConfig,
} from "#framework/adapters/vercel/vercel-services-config.js";
import { resolveEveBinaryPath } from "#shared/resolve-eve-binary.js";

export type { EveVercelAgentServiceContext, EveVercelAgentServiceOverrides };

/** A route accepted by eve's Vercel configuration composer. */
export interface EveVercelRouteConfig {
  readonly destination?: string | { readonly service?: string; readonly type?: string };
  readonly handle?: string;
  readonly src?: string;
  readonly transforms?: readonly Record<string, unknown>[];
  readonly [key: string]: unknown;
}

/** A service accepted by eve's Vercel configuration composer. */
export interface EveVercelServiceConfig {
  readonly buildCommand?: string;
  readonly entrypoint?: string;
  readonly framework?: string;
  readonly mount?: string | { readonly path?: string; readonly subdomain?: string };
  readonly outputDirectory?: string;
  readonly routes?: readonly EveVercelRouteConfig[];
  readonly root?: string;
  readonly type?: string;
  readonly [key: string]: unknown;
}

/** The portion of a programmatic Vercel configuration composed by eve. */
export interface EveVercelConfig {
  readonly experimentalServices?: unknown;
  readonly experimentalServicesV2?: unknown;
  readonly routes?: readonly EveVercelRouteConfig[];
  readonly services?:
    | Readonly<Record<string, EveVercelServiceConfig>>
    | readonly (EveVercelServiceConfig & { readonly name: string })[];
  readonly [key: string]: unknown;
}

/** Options for composing an eve workspace into a programmatic Vercel configuration. */
export interface WithEveOptions {
  /** Eve workspace root. Defaults to the workspace containing the directory evaluating `vercel.ts`. */
  readonly root?: string;
  /**
   * Additional Vercel service fields (such as `bindings`, `functions`, `memory`, or `maxDuration`)
   * merged into each generated eve service. Pass an object to apply to every generated agent
   * service, or a function receiving `{ name, serviceName }` to customize per agent.
   *
   * Fields owned by `withEve` (`buildCommand`, `devCommand`, `entrypoint`, `framework`, `mount`,
   * `outputDirectory`, `root`, `routePrefix`, and `routes`) cannot be set here.
   */
  readonly service?:
    | EveVercelAgentServiceOverrides
    | ((agent: EveVercelAgentServiceContext) => EveVercelAgentServiceOverrides | undefined);
}

function toInternalConfig(config: EveVercelConfig): VercelServicesConfig {
  return config as VercelServicesConfig;
}

function assertComposableConfig(
  config: EveVercelConfig,
  agentNames: readonly (string | undefined)[],
): void {
  if (config.experimentalServices !== undefined || config.experimentalServicesV2 !== undefined) {
    throw new Error(
      "withEve cannot compose experimentalServices or experimentalServicesV2. Remove the obsolete field and define authored services under services.",
    );
  }

  const internalConfig = toInternalConfig(config);
  const services = createServiceConfigRecord(internalConfig.services);
  for (const name of agentNames) {
    const agentLabel = JSON.stringify(name ?? "the default agent");
    const serviceName = createEveServiceName(name);
    if (
      Object.hasOwn(services, serviceName) ||
      (name === undefined && Object.values(services).some((service) => service.framework === "eve"))
    ) {
      throw new Error(
        `Vercel service key ${JSON.stringify(serviceName)} conflicts with the service generated for eve agent ${agentLabel}. Remove or rename the authored service; withEve owns this key.`,
      );
    }

    const publicRoutePrefix = name === undefined ? "" : `/eve/${name}`;
    const routeSources = [
      createEveServiceRouteSrc(publicRoutePrefix),
      createEveHomeRouteSrc(publicRoutePrefix),
    ].filter((routeSrc): routeSrc is string => routeSrc !== undefined);
    for (const routeSrc of routeSources) {
      if (config.routes?.some((route) => route.src === routeSrc)) {
        throw new Error(
          `Vercel route ${JSON.stringify(routeSrc)} conflicts with the route generated for eve agent ${agentLabel}. Remove the authored route; withEve adds it automatically.`,
        );
      }
    }
  }
}

/**
 * Add an eve project's generated agent services and transport routes to `vercel.ts`.
 *
 * The returned object is a plain Vercel configuration. Vercel resolves it before independently
 * building the authored services and each generated eve agent service.
 */
export async function withEve<TConfig extends EveVercelConfig>(
  config: TConfig,
  options: WithEveOptions = {},
): Promise<
  Omit<TConfig, "routes" | "services"> & {
    readonly routes: readonly EveVercelRouteConfig[];
    readonly services: Readonly<Record<string, EveVercelServiceConfig>>;
  }
> {
  const requestedRoot = resolve(options.root ?? process.cwd());
  const context = await resolveEveProjectContext(requestedRoot);
  if (
    context.kind === "workspace-member" ||
    (options.root !== undefined && context.environmentRoot !== requestedRoot)
  ) {
    throw new Error(`withEve must run at an eve project root; received ${requestedRoot}.`);
  }
  const root = context.environmentRoot;

  const agents =
    context.kind === "standalone"
      ? [
          {
            appRoot: context.appRoot,
            name: undefined,
            publicRoutePrefix: "",
            workspaceMember: false,
          },
        ]
      : context.workspace.members.map((member) => ({
          appRoot: member.appRoot,
          name: member.name,
          publicRoutePrefix: `/eve/${member.name}`,
          workspaceMember: true,
        }));
  if (agents.length === 0) {
    throw new Error(
      `withEve found no workspace agents under ${join(root, "agents")}. Add an agent or remove withEve from vercel.ts.`,
    );
  }

  const agentNames = agents.map((agent) => agent.name);
  const generatedAgents: readonly EveVercelAgentServiceContext[] = agents.map((agent) => {
    const serviceName = createEveServiceName(agent.name);
    return agent.name === undefined ? { serviceName } : { name: agent.name, serviceName };
  });
  assertComposableConfig(config, agentNames);

  const outputDirectory = join(root, ".vercel", "output");
  const internalConfig = toInternalConfig(config);
  const assembled = assembleEveVercelServices({
    agents: agents.map((agent) => ({
      agent: {
        appRoot: agent.appRoot,
        buildCommand: `node ${quoteVercelShellArgument(
          toVercelRelativePath(agent.appRoot, resolveEveBinaryPath(agent.appRoot)),
        )} build`,
        devCommand: `node ${quoteVercelShellArgument(
          toVercelRelativePath(agent.appRoot, resolveEveBinaryPath(agent.appRoot)),
        )} dev --no-ui`,
        name: agent.name,
        publicRoutePrefix: agent.publicRoutePrefix,
        workspaceMember: agent.workspaceMember,
      },
      target: {
        hostOutputDirectory: outputDirectory,
        projectRoot: root,
      },
    })),
    routes: internalConfig.routes,
    services: createServiceConfigRecord(internalConfig.services),
  });

  const services = applyEveServiceOverrides({
    agents: generatedAgents,
    serviceOption: options.service,
    services: assembled.services,
  });

  await Promise.all(
    assembled.rootDirectories.map((directory) => mkdir(directory, { recursive: true })),
  );
  if (context.kind === "workspace") {
    await writeMultiAgentSummary(context.workspace);
  }

  return {
    ...config,
    routes: assembled.routes as readonly EveVercelRouteConfig[],
    services: services as Readonly<Record<string, EveVercelServiceConfig>>,
  };
}
