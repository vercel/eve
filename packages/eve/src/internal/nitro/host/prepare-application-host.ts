import { join } from "node:path";

import { compileAgentInWorkspace } from "#compiler/compile-agent.js";
import { isVercelBuildEnvironment } from "#shared/vercel-environment.js";
import type { ApplicationBuildWorkspace } from "#internal/nitro/host/build-workspace.js";
import {
  type BuiltInWorkflowWorldTarget,
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
} from "#internal/nitro/host/compiled-artifacts.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import { buildWorkspaceExtensions } from "#internal/nitro/host/workspace-extensions.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import { resolveSchedules } from "#schedules/runtime/resolve-schedule.js";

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
  const schedules = resolveSchedules({ graph: compileResult.graph });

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

function resolveProductionWorkflowWorldTarget(): BuiltInWorkflowWorldTarget {
  if (isVercelBuildEnvironment()) {
    return "vercel";
  }

  return "local";
}
