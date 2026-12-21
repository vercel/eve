import { join } from "node:path";

import { extensionOverridePaths, type ExtensionMountMetadata } from "#shared/host-metadata.js";
import type { GeneratedCompiledArtifactsFiles } from "#internal/nitro/host/compiled-artifacts.js";
import { findAuthoredPackageRoot } from "#internal/authored-package-boundary.js";
import { resolveAuthoredTsConfigPath } from "#internal/bundler/authored-plugins.js";
import {
  createExternalsPolicy,
  type ExternalsPolicy,
} from "#internal/nitro/host/externals-policy.js";
import { createHostRouteTable, type HostRouteTable } from "#internal/nitro/host/host-routes.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import type { HostRuntime } from "#internal/nitro/host/runtime-plugin.js";
import { createEveVercelOptions } from "#internal/nitro/host/vercel-build-output-config.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";

export interface HostMode {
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
  readonly agentName: string;
  readonly authored: HostAuthoredSources;
  readonly extensionMounts: readonly ExtensionMountMetadata[];
  readonly extensionOverridePaths: ReadonlyMap<string, string>;
  readonly externals: ExternalsPolicy;
  readonly preset: "vercel" | undefined;
  readonly routes: HostRouteTable;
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
  const { graph, hostMetadata, paths } = preparedHost.compileResult;
  const packageRoot = findAuthoredPackageRoot(appRoot) ?? appRoot;
  const { preset } = mode;
  const instrumented = compiledArtifacts.instrumentationPluginPath !== undefined;
  const rootNodeMeta = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
  const routes = createHostRouteTable({
    channelRoutes: rootNodeMeta.channelRoutes,
    graph,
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

  return {
    agentName: hostMetadata.agentName,
    authored: { packageRoot, tsconfig: resolveAuthoredTsConfigPath(packageRoot) },
    extensionMounts: hostMetadata.extensionMounts,
    extensionOverridePaths: extensionOverridePaths(hostMetadata),
    externals: createExternalsPolicy({ hostMetadata, preset }),
    locations: {
      appRoot,
      buildDir: dirs.buildDir,
      compiledArtifacts,
      outputDir: dirs.outputDir,
      skillsRoot: join(
        paths.compileDirectoryPath,
        graph.root.agent.workspaceResourceRoot.logicalPath,
        "skills",
      ),
      workflowBuildDir: preparedHost.workflowBuildDir,
    },
    preset,
    routes,
    runtime: {
      lazyWorkflowWorld: preset === "vercel",
      workflowSandbox: hasWorkflowProgram(graph, compiledArtifacts),
    },
    runtimePlugins,
    skills: graph.root.agent.skills.map((skill) => skill.name),
    vercel: createEveVercelOptions({
      agentName: hostMetadata.agentName,
      enabled: preset === "vercel",
      publicRoutePrefix: mode.publicRoutePrefix,
      routeTable: routes,
      workspaceMember: mode.workspaceMember,
    }),
    websocket: routes.routes.some((route) => route.method === "WEBSOCKET"),
    ...(hostMetadata.workflowVm !== undefined && { workflowVm: hostMetadata.workflowVm }),
  };
}

function hasWorkflowProgram(
  graph: ResolvedAgentGraphBundle,
  compiledArtifacts: Pick<GeneratedCompiledArtifactsFiles, "usesWorkflowProgram">,
): boolean {
  if (compiledArtifacts.usesWorkflowProgram === true) return true;
  for (const node of graph.nodesByNodeId.values()) {
    if (node.agent.tools.some((tool) => tool.workflowProgram !== undefined)) return true;
  }
  return false;
}
