import type { HostBuildMetadata } from "#shared/host-metadata.js";
import {
  bundleAuthoredModuleForGeneration,
  bundleAuthoredRuntimeEntriesForGeneration,
} from "#internal/authored-module-loader.js";
import { collectHostTracedDependencies } from "#internal/host-traced-dependencies.js";
import { resolveInstrumentationLayout } from "#internal/instrumentation-layout.js";
import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { mapConcurrent } from "#shared/map-concurrent.js";

interface PreparedAuthoredRuntimeInstrumentation {
  readonly kind: "directory";
  readonly moduleCodeBySlot: Readonly<Record<string, string>>;
}

export interface PreparedAuthoredRuntimeModules {
  readonly agentEntryFileName: string;
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly channelsEntryFileName: string;
  readonly entryChunks: Readonly<Record<string, string>>;
  readonly hostBundledPackageRoots: readonly string[];
  readonly instrumentation: PreparedAuthoredRuntimeInstrumentation;
}

export async function prepareAuthoredRuntimeModules(input: {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
}): Promise<PreparedAuthoredRuntimeModules> {
  const hostBundle = {
    tracedDependencies: collectHostTracedDependencies(input.hostMetadata),
    externalPackageRoots: new Set<string>(),
  };
  const {
    agentEntryFileName,
    authoredWorkflowModules,
    channelsEntryFileName,
    chunks: entryChunks,
  } = await bundleAuthoredRuntimeEntriesForGeneration({
    agentEntryPath: input.agentEntryPath,
    appRoot: input.appRoot,
    graph: input.graph,
    hostBundle,
    hostMetadata: input.hostMetadata,
  });
  const layout = resolveInstrumentationLayout({ agentRoot: input.hostMetadata.agentRoot });
  const externalDependencies = input.hostMetadata.externalDependencies;
  const bundleInstrumentationModule = async (sourcePath: string): Promise<string> =>
    await bundleAuthoredModuleForGeneration(sourcePath, { externalDependencies, hostBundle });
  const moduleCodeBySlot = Object.fromEntries(
    await mapConcurrent(Object.entries(layout.modulePathsBySlot), async ([slot, sourcePath]) => [
      slot,
      await bundleInstrumentationModule(sourcePath),
    ]),
  );
  const instrumentation = { kind: "directory", moduleCodeBySlot } as const;

  return {
    agentEntryFileName,
    authoredWorkflowModules,
    channelsEntryFileName,
    entryChunks,
    hostBundledPackageRoots: [...hostBundle.externalPackageRoots].sort(),
    instrumentation,
  };
}
