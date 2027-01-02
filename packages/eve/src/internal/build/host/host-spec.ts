import { join } from "node:path";

import { extensionOverridePaths, type ExtensionMountMetadata } from "#shared/host-metadata.js";
import type { GeneratedCompiledArtifactsFiles } from "#internal/build/host/compiled-artifacts.js";
import { findAuthoredPackageRoot } from "#internal/authored-package-boundary.js";
import { resolveAuthoredTsConfigPath } from "#internal/bundler/authored-plugins.js";
import {
  createExternalsPolicy,
  type ExternalsPolicy,
} from "#internal/build/host/externals-policy.js";
import { createHostRouteTable, type HostRouteTable } from "#routes/host-route-table.js";
import type { PreparedApplicationHost } from "#internal/build/host/types.js";
import type { HostRuntime } from "#internal/build/host/runtime-plugin.js";
import { createEveVercelOptions } from "#internal/build/host/vercel-build-output-config.js";
import { hasQuickJSFlowAssets } from "#internal/workflow-build/builder-support.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { collectLegacyAgentNames, deriveHostedAgentId } from "#execution/request-agent.js";
import type { EveHostMode } from "#shared/host-mode.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { readWorkflowProgramOptions } from "#tools/workflow-program-input.js";

export interface HostMode {
  readonly host?: EveHostMode;
  readonly preset: "vercel" | undefined;
  readonly publicRoutePrefix?: string;
  readonly vercelService?: boolean;
  readonly workspaceMember?: boolean;
}

export interface HostDirectories {
  readonly buildDir: string;
  readonly outputDir: string;
}

export type HostRuntimePlugin =
  | "connection-drain"
  | "instrumentation"
  | "timezone-schedules"
  | "sandbox-shutdown"
  | "skill-files";

export interface HostSpec {
  readonly agentId?: string;
  readonly agentName: string;
  readonly authored: HostAuthoredSources;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly extensionOverridePaths: ReadonlyMap<string, string>;
  readonly externals: ExternalsPolicy;
  readonly host: EveHostMode;
  readonly legacyAgentNames?: readonly string[];
  readonly preset: "vercel" | undefined;
  readonly routes: HostRouteTable<"production">;
  readonly runtime: HostRuntime;
  readonly runtimePlugins: readonly HostRuntimePlugin[];
  readonly skills: readonly string[];
  readonly vercel: ReturnType<typeof createEveVercelOptions>;
  readonly websocket: boolean;
  readonly workflowVm?: AgentWorkflowVmDefinition;
  readonly locations: HostLocations;
}

interface HostAuthoredSources {
  readonly packageRoot: string;
  readonly tsconfig: string | false;
}

interface HostLocations {
  readonly appRoot: string;
  readonly buildDir: string;
  readonly compiledArtifacts: GeneratedCompiledArtifactsFiles;
  readonly outputDir: string;
  readonly skillsRoot: string;
  readonly workflowBuildDir: string;
}

export function createHostSpec(
  preparedHost: PreparedApplicationHost,
  mode: HostMode,
  dirs: HostDirectories,
): HostSpec {
  const { appRoot, compiledArtifacts } = preparedHost;
  const { agentConfig, hostMetadata, paths } = preparedHost.compileResult;
  const packageRoot = findAuthoredPackageRoot(appRoot) ?? appRoot;
  const { preset } = mode;
  const host: EveHostMode = mode.host ?? "workflow";
  const instrumented = compiledArtifacts.instrumentationPluginPath !== undefined;
  const rootNodeMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const flatRoot = flattenAgentConfigExtensions(agentConfig);
  const routes = createHostRouteTable({
    agentConfig,
    channelRoutes: rootNodeMeta.channelRoutes,
    host,
    mode: "production",
    scheduleRegistrations: preparedHost.scheduleRegistrations,
    vercel: preset === "vercel",
    vercelService: mode.vercelService === true,
  });
  const runtimePlugins: HostRuntimePlugin[] = [
    "skill-files",
    ...(instrumented ? (["instrumentation"] as const) : []),
    ...(preset !== "vercel" && routes.scheduleTasks.some((task) => task.timezone !== undefined)
      ? (["timezone-schedules"] as const)
      : []),
    "sandbox-shutdown",
    ...(preset !== "vercel" ? (["connection-drain"] as const) : []),
  ];

  const skillNames = Object.entries(flatRoot.skills ?? {}).flatMap(([key, entry]) => {
    if (isDynamicSentinel(entry) || typeof entry !== "object" || entry === null) return [];
    const name = (entry as { readonly name?: unknown }).name;
    return [typeof name === "string" ? name : key];
  });

  const publicRoutePrefix = normalizePublicRoutePrefix(mode.publicRoutePrefix);
  const agentId = deriveHostedAgentId({
    agentName: hostMetadata.agentName,
    publicRoutePrefix,
    workspaceMember: mode.workspaceMember,
  });
  const legacyAgentNames =
    agentId === undefined
      ? undefined
      : collectLegacyAgentNames(agentConfig.id ?? hostMetadata.agentName);

  return {
    ...(agentId !== undefined && { agentId }),
    agentName: hostMetadata.agentName,
    authored: { packageRoot, tsconfig: resolveAuthoredTsConfigPath(packageRoot) },
    extensionMounts: hostMetadata.extensionMounts,
    extensionOverridePaths: extensionOverridePaths(hostMetadata),
    externals: createExternalsPolicy({ hostMetadata, preset }),
    host,
    ...(legacyAgentNames !== undefined && legacyAgentNames.length > 0 && { legacyAgentNames }),
    locations: {
      appRoot,
      buildDir: dirs.buildDir,
      compiledArtifacts,
      outputDir: dirs.outputDir,
      skillsRoot: join(
        paths.compileDirectoryPath,
        rootNodeMeta.workspaceResourceRoot.logicalPath,
        "skills",
      ),
      workflowBuildDir: preparedHost.workflowBuildDir,
    },
    preset,
    routes,
    runtime: {
      host,
      lazyWorkflowWorld: host !== "world" && preset === "vercel",
      workflowSandbox: host !== "world" && hasWorkflowProgram(agentConfig),
    },
    runtimePlugins,
    skills: skillNames,
    vercel: createEveVercelOptions({
      agentName: hostMetadata.agentName,
      enabled: preset === "vercel",
      excludeQuickJSAssets: host !== "world" && hasQuickJSFlowAssets(hostMetadata.workflowVm),
      host,
      publicRoutePrefix: mode.publicRoutePrefix,
      routeTable: routes,
      workspaceMember: mode.workspaceMember,
    }),
    websocket: routes.routes.some((route) => route.method === "WEBSOCKET"),
    ...(hostMetadata.workflowVm !== undefined && { workflowVm: hostMetadata.workflowVm }),
  };
}

function hasWorkflowProgram(config: RuntimeAgentDefinition): boolean {
  const flat = flattenAgentConfigExtensions(config);
  for (const tool of Object.values(flat.tools ?? {})) {
    if (isDynamicSentinel(tool)) return true;
    if (
      typeof tool === "object" &&
      tool !== null &&
      readWorkflowProgramOptions(tool) !== undefined
    ) {
      return true;
    }
  }
  for (const sub of Object.values(flat.subagents ?? {})) {
    if (!isDynamicSentinel(sub) && !isRemoteAgentDefinition(sub) && hasWorkflowProgram(sub)) {
      return true;
    }
  }
  return false;
}
