import { join } from "node:path";

import { buildStaticManifestInWorkspace } from "#compiler/build-manifest.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { ApplicationBuildWorkspace } from "#internal/build/host/build-workspace.js";
import {
  type BuiltInWorkflowWorldTarget,
  prepareCompiledArtifacts,
  refreshCompiledArtifactsData,
} from "#internal/build/host/compiled-artifacts.js";
import type { PreparedApplicationHost } from "#internal/build/host/types.js";
import { buildWorkspaceExtensions } from "#internal/build/host/workspace-extensions.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import { resolveSchedules } from "#schedules/runtime/resolve-schedule.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";

export async function prepareProductionApplicationHost(
  workspace: ApplicationBuildWorkspace,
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

  const compiledArtifacts = await prepareCompiledArtifacts({
    compileResult,
    defaultWorkflowWorld: resolveProductionWorkflowWorldTarget(),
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
  hosted?: {
    readonly hostedAgentId?: string;
    readonly hostedLegacyAgentNames?: readonly string[];
  },
): Promise<void> {
  await refreshCompiledArtifactsData(host.compiledArtifacts, {
    compileResult: host.compileResult,
    hostedAgentId: hosted?.hostedAgentId,
    hostedLegacyAgentNames: hosted?.hostedLegacyAgentNames,
  });
}

function resolveProductionWorkflowWorldTarget(): BuiltInWorkflowWorldTarget {
  if (isVercelEnvironment()) {
    return "vercel";
  }

  return "local";
}
