import { join } from "node:path";

import { compileAgentInWorkspace } from "#compiler/compile-agent.js";
import type { ApplicationBuildWorkspace } from "#internal/application/build-workspace.js";
import {
  type BuiltInWorkflowWorldTarget,
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
} from "#internal/application/compiled-artifacts.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import { buildWorkspaceExtensions } from "#internal/nitro/host/workspace-extensions.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import { resolveSchedules } from "#runtime/schedules/resolve-schedule.js";

export async function prepareProductionApplicationHost(
  workspace: ApplicationBuildWorkspace,
): Promise<PreparedApplicationHost & { readonly moduleGraph: AuthoredModuleGraph }> {
  await buildWorkspaceExtensions(workspace.appRoot);
  const { compileResult, moduleGraph } = await compileAgentInWorkspace({
    artifactLocations: {
      publishedRoot: join(workspace.publication.output.finalDir, ".eve"),
      writeRoot: workspace.compiler.artifactsDir,
    },
    startPath: workspace.appRoot,
  });
  const schedules = await resolveSchedules({ manifest: compileResult.manifest });

  const compiledArtifacts = await writeCompiledArtifactsFiles({
    compileResult,
    defaultWorkflowWorld: resolveProductionWorkflowWorldTarget(),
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
): Promise<void> {
  await writeCompiledArtifactsData({ compileResult: host.compileResult, outDir });
}

import { usesPlatformOutput } from "#platform/entities.js";
import { builtInPlatformBuild } from "#platform/selection.js";

function resolveProductionWorkflowWorldTarget(): BuiltInWorkflowWorldTarget {
  if (usesPlatformOutput(builtInPlatformBuild())) {
    return "vercel";
  }

  return "local";
}
