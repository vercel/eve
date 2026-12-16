import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { findEveProjectContext } from "#internal/project-context.js";
import { assembleEveVercelServices } from "#framework/adapters/vercel/assemble-eve-services.js";
import {
  quoteVercelShellArgument,
  toVercelRelativePath,
} from "#framework/adapters/vercel/build-command.js";
import {
  createEveServiceName,
  type EveVercelAgentTarget,
} from "#framework/adapters/vercel/eve-service-contribution.js";
import { findConfiguredEveServiceEntry } from "#framework/adapters/vercel/vercel-service-config-operations.js";
import {
  createServiceConfigRecord,
  hasServices,
  readVercelJsonFile,
  type VercelServicesConfig,
} from "#framework/adapters/vercel/vercel-services-config.js";
import {
  resolveSharedEveDevServer,
  type EveFrameworkHost,
  type EveProcessHandle,
} from "#framework/eve-server.js";
import { resolveEveBinaryPath } from "#shared/resolve-eve-binary.js";
import { readOptionalFile } from "#shared/read-optional-file.js";
import { findClosestLinkedVercelDirectory } from "#shared/vercel-output-directory.js";

const EVE_BASE_URL_ENV = "EVE_BASE_URL";

const VITE_DEFAULT_FS_DENY = [
  ".env",
  ".env.*",
  "*.{crt,pem,key,p12,pfx,cer,der}",
  ".npmrc",
  ".yarnrc.yml",
  "**/.git/**",
];

export function eveStateFsDeny(configured: readonly string[] | undefined): string[] {
  return [...(configured === undefined ? VITE_DEFAULT_FS_DENY : []), "**/.eve/**"];
}

export function normalizeHttpOrigin(value: string, setting: string): string {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(`${setting} must be an absolute http(s) URL such as http://127.0.0.1:2000.`);
  }
  return url.origin;
}

export function readEveBaseUrlOrigin(): string | undefined {
  const configuredEveBaseUrl = process.env[EVE_BASE_URL_ENV]?.trim();
  return configuredEveBaseUrl
    ? normalizeHttpOrigin(configuredEveBaseUrl, EVE_BASE_URL_ENV)
    : undefined;
}

export type EveFrameworkAgent = Omit<EveVercelAgentTarget, "buildCommand" | "devCommand">;

export async function resolveEveAgents(projectRoot: string): Promise<readonly EveFrameworkAgent[]> {
  const context = await findEveProjectContext(projectRoot);
  if (
    context?.kind === "workspace" &&
    context.workspace.root === projectRoot &&
    context.workspace.members.length > 0
  ) {
    return context.workspace.members.map((member) => ({
      appRoot: member.appRoot,
      name: member.name,
      publicRoutePrefix: `/eve/${member.name}`,
      workspaceMember: true,
    }));
  }
  return [{ appRoot: projectRoot, publicRoutePrefix: "" }];
}

export async function resolveEveAgentDevServer(
  agent: EveFrameworkAgent,
  host: EveFrameworkHost,
  timeoutMs: number | undefined,
): Promise<EveProcessHandle> {
  const configuredOrigin = readEveBaseUrlOrigin();
  if (configuredOrigin !== undefined) {
    return { origin: configuredOrigin };
  }

  return resolveSharedEveDevServer({
    appRoot: agent.appRoot,
    host,
    logLabel: agent.name,
    timeoutMs,
    workspaceAgentName: agent.name,
  });
}

export async function addEveVercelServices(
  readConfig: () => Promise<VercelServicesConfig>,
  input: {
    readonly agents: readonly EveFrameworkAgent[];
    readonly eveBuildCommand: string | undefined;
    readonly host: EveFrameworkHost;
    readonly hostRoot: string;
  },
): Promise<VercelServicesConfig | undefined> {
  const vercelDirectory = await findClosestLinkedVercelDirectory(input.hostRoot);
  const linkedRoot = vercelDirectory === undefined ? input.hostRoot : dirname(vercelDirectory);
  for (const root of new Set([input.hostRoot, linkedRoot])) {
    if ((await readOptionalFile(join(root, "vercel.ts")))?.includes("eve/vercel")) {
      return undefined;
    }
  }

  const hostConfig = await readVercelJsonFile(join(input.hostRoot, "vercel.json"));
  const rootConfig =
    linkedRoot === input.hostRoot || hasServices(hostConfig.services)
      ? hostConfig
      : await readVercelJsonFile(join(linkedRoot, "vercel.json"));
  const rootServices = createServiceConfigRecord(rootConfig.services);
  if (Object.keys(rootServices).length > 0) {
    for (const agent of input.agents) {
      if (findConfiguredEveServiceEntry(rootServices, agent) !== undefined) {
        continue;
      }
      const expectedService =
        agent.name === undefined
          ? `an eve service (framework "eve")`
          : `an eve service named "${createEveServiceName(agent.name)}" (framework "eve")`;
      throw new Error(
        `vercel.json already defines services, so the eve ${input.host.label} integration cannot add a generated eve service for ${agent.name ?? "the default agent"}. Add ${expectedService} to vercel.json, or remove services from vercel.json.`,
      );
    }
    return undefined;
  }

  if (rootConfig.experimentalServices !== undefined) {
    console.warn(
      `[eve] vercel.json defines experimentalServices, which Vercel no longer routes. The eve ${input.host.label} integration now generates the stable services config automatically — remove experimentalServices from vercel.json.`,
    );
  }

  const config = await readConfig();
  const assembled = assembleEveVercelServices({
    agents: input.agents.map((agent) => ({
      agent: {
        ...agent,
        buildCommand:
          input.eveBuildCommand ??
          `node ${quoteVercelShellArgument(
            toVercelRelativePath(agent.appRoot, resolveEveBinaryPath(agent.appRoot)),
          )} build`,
      },
      target: {
        hostOutputDirectory: join(input.hostRoot, ".vercel", "output"),
        projectRoot: input.hostRoot,
      },
    })),
    routes: config.routes,
    services: createServiceConfigRecord(config.services),
  });
  await Promise.all(
    assembled.rootDirectories.map((directory) => mkdir(directory, { recursive: true })),
  );
  return { ...config, routes: assembled.routes, services: assembled.services };
}
