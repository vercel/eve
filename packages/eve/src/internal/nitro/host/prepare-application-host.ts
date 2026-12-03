import { compileAgentInWorkspace, type CompileAgentResult } from "#compiler/compile-agent.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import { resolveSchedules } from "#runtime/schedules/resolve-schedule.js";
import type { ResolvedScheduleDefinition } from "#runtime/types.js";
import type { ApplicationBuildWorkspace } from "#internal/application/build-workspace.js";
import { join } from "node:path";
import {
  type BuiltInWorkflowWorldTarget,
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
} from "#internal/application/compiled-artifacts.js";
import { buildWorkspaceExtensions } from "#internal/nitro/host/workspace-extensions.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";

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
    ...createPreparedApplicationHost({
      compileResult,
      compiledArtifacts,
      schedules,
      workflowBuildDir: workspace.workflow.buildDir,
    }),
    moduleGraph,
  };
}

export async function refreshProductionCompiledArtifacts(
  host: PreparedApplicationHost,
  outDir: string,
): Promise<void> {
  await writeCompiledArtifactsData({ compileResult: host.compileResult, outDir });
}

function createPreparedApplicationHost(input: {
  readonly compileResult: CompileAgentResult;
  readonly compiledArtifacts: PreparedApplicationHost["compiledArtifacts"];
  readonly schedules: readonly ResolvedScheduleDefinition[];
  readonly workflowBuildDir: string;
}): PreparedApplicationHost {
  return {
    appRoot: input.compileResult.project.appRoot,
    compileResult: input.compileResult,
    compiledArtifacts: input.compiledArtifacts,
    scheduleRegistrations: createScheduleRegistrations(input.schedules),
    schedules: input.schedules,
    workflowBuildDir: input.workflowBuildDir,
  };
}

function resolveProductionWorkflowWorldTarget(): BuiltInWorkflowWorldTarget {
  if (process.env.VERCEL) {
    return "vercel";
  }

  return "local";
}
