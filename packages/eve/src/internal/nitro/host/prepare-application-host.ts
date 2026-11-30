import { compileAgentInWorkspace, type CompileAgentResult } from "#compiler/compile-agent.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import { createScheduleRegistrations } from "#runtime/schedules/register.js";
import { resolveSchedules } from "#runtime/schedules/resolve-schedule.js";
import type { ResolvedScheduleDefinition } from "#runtime/types.js";
import type { ApplicationBuildWorkspace } from "#internal/application/build-workspace.js";
import { join } from "node:path";
import { selectRuntimePlatformModule } from "#platform/selection.js";
import {
  type BuiltInWorkflowWorldTarget,
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
  writeDevelopmentCompiledArtifactsFiles,
} from "#internal/application/compiled-artifacts.js";
import {
  discardDevelopmentGeneration,
  stageDevelopmentGeneration,
} from "#internal/nitro/development-generation.js";
import {
  createDevelopmentHostWorkspace,
  type DevelopmentHostWorkspace,
  removeDevelopmentHostWorkspace,
} from "#internal/nitro/host/dev-host-workspace.js";
import {
  buildWorkspaceExtensions,
  prepareDevelopmentWorkspaceExtensions,
  type WorkspaceExtension,
} from "#internal/nitro/host/workspace-extensions.js";
import type {
  PreparedApplicationHost,
  PreparedDevelopmentApplicationHost,
} from "#internal/nitro/host/types.js";

export async function prepareDevelopmentApplicationHost(
  appRoot: string,
  options: {
    readonly changedPaths?: readonly string[];
    readonly developmentExtensions?: DevelopmentExtensionSelection;
    readonly previousExtensions?: readonly WorkspaceExtension[];
    readonly workspace?: DevelopmentHostWorkspace;
  } = {},
): Promise<PreparedDevelopmentApplicationHost> {
  const extensionPreparation: {
    appRoot: string;
    changedPaths?: readonly string[];
    previousExtensions?: readonly WorkspaceExtension[];
  } = { appRoot };
  if (options.changedPaths !== undefined) {
    extensionPreparation.changedPaths = options.changedPaths;
  }
  if (options.previousExtensions !== undefined) {
    extensionPreparation.previousExtensions = options.previousExtensions;
  }
  const workspaceExtensions = await prepareDevelopmentWorkspaceExtensions(extensionPreparation);
  const workspace = options.workspace ?? (await createDevelopmentHostWorkspace(appRoot));
  let generation: Awaited<ReturnType<typeof stageDevelopmentGeneration>> | undefined;

  try {
    const { compileResult } = await compileAgentInWorkspace({
      artifactLocations: {
        publishedRoot: join(appRoot, ".eve"),
        writeRoot: workspace.compilerArtifactsDir,
      },
      developmentExtensions: options.developmentExtensions,
      startPath: appRoot,
    });
    const schedules = await resolveSchedules({ manifest: compileResult.manifest });
    generation = await stageDevelopmentGeneration(compileResult);
    const compiledArtifacts = await writeDevelopmentCompiledArtifactsFiles({
      authoredWorkflowModules: generation.authoredWorkflowModules,
      compileResult,
      outDir: workspace.artifactsDir,
      platformModule: selectRuntimePlatformModule(appRoot),
      runtimeAppRoot: generation.runtimeAppRoot,
    });
    return {
      ...createPreparedApplicationHost({
        compileResult,
        compiledArtifacts,
        schedules,
        workflowBuildDir: workspace.workflowBuildDir,
      }),
      generation,
      workspaceExtensions,
      workspace,
    };
  } catch (error) {
    const cleanupOperations: Promise<void>[] = [removeDevelopmentHostWorkspace(workspace)];
    if (generation !== undefined) {
      cleanupOperations.push(discardDevelopmentGeneration(generation));
    }
    const cleanup = await Promise.allSettled(cleanupOperations);
    const cleanupErrors = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        "Failed to prepare and discard a development host candidate.",
        { cause: error },
      );
    }
    throw error;
  }
}

export async function prepareProductionApplicationHost(
  workspace: ApplicationBuildWorkspace,
  defaultWorkflowWorld: BuiltInWorkflowWorldTarget,
  options: { readonly deferInstrumentationSetup?: boolean; readonly platformModule?: string } = {},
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
    defaultWorkflowWorld,
    deferInstrumentationSetup: options.deferInstrumentationSetup,
    outDir: workspace.host.artifactsDir,
    platformModule: options.platformModule ?? selectRuntimePlatformModule(workspace.appRoot),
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
