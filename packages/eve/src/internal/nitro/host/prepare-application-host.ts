import { join } from "node:path";

import { buildStaticManifestInWorkspace } from "#compiler/build-manifest.js";
import { deriveHostedAgentId } from "#execution/request-agent.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ApplicationBuildWorkspace } from "#internal/nitro/host/build-workspace.js";
import {
  type BuiltInWorkflowWorldTarget,
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
} from "#internal/nitro/host/compiled-artifacts.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import { buildWorkspaceExtensions } from "#internal/nitro/host/workspace-extensions.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import { resolveSchedules } from "#schedules/runtime/resolve-schedule.js";
import { normalizePublicRoutePrefix } from "#shared/public-route-prefix.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";

export async function prepareProductionApplicationHost(
  workspace: ApplicationBuildWorkspace,
  hostedAgent?: {
    readonly publicRoutePrefix?: string;
    readonly workspaceMember?: boolean;
  },
): Promise<PreparedApplicationHost & { readonly moduleGraph: AuthoredModuleGraph }> {
  await buildWorkspaceExtensions(workspace.appRoot);
  const { moduleGraph, result: compileResult } = await buildStaticManifestInWorkspace({
    artifactLocations: {
      publishedRoot: join(workspace.publication.output.finalDir, ".eve"),
      writeRoot: workspace.compiler.artifactsDir,
    },
    startPath: workspace.appRoot,
  });
  const schedules = resolveSchedules({
    agentConfig: compileResult.agentConfig,
    agentName: compileResult.hostMetadata.agentName,
  });
  const hostedAgentId = deriveHostedAgentId({
    agentName: compileResult.hostMetadata.agentName,
    publicRoutePrefix: normalizePublicRoutePrefix(hostedAgent?.publicRoutePrefix),
    workspaceMember: hostedAgent?.workspaceMember,
  });

  const compiledArtifacts = await writeCompiledArtifactsFiles({
    compileResult,
    defaultWorkflowWorld: resolveProductionWorkflowWorldTarget(),
    ...(hostedAgentId !== undefined && { hostedAgentId }),
    outDir: workspace.host.artifactsDir,
  });

  return {
    appRoot: compileResult.project.appRoot,
    compileResult,
    compiledArtifacts,
    moduleGraph,
    scheduleRegistrations: createScheduleRegistrations(schedules),
    schedules,
    workflowBuildDir: workspace.workflow.buildDir,
  };
}

export async function refreshProductionCompiledArtifacts(
  host: PreparedApplicationHost,
  outDir: string,
  hostedAgentId?: string,
): Promise<void> {
  await writeCompiledArtifactsData({
    compileResult: host.compileResult,
    ...(hostedAgentId !== undefined && { hostedAgentId }),
    outDir,
  });
}

function resolveProductionWorkflowWorldTarget(): BuiltInWorkflowWorldTarget {
  if (isVercelEnvironment()) {
    return "vercel";
  }

  return "local";
}
