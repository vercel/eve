import type { StaticNodeSlotMap } from "#compiler/static-agent-entry.js";
import {
  bundleAuthoredAgentEntryForGeneration,
  bundleAuthoredModuleForGeneration,
  bundleAuthoredRuntimeEntriesForGeneration,
  COMPILED_AGENT_ENTRY_FILE_NAME,
} from "#internal/authored-module-loader.js";
import { collectHostTracedDependencies } from "#internal/host-traced-dependencies.js";
import { resolveInstrumentationLayout } from "#internal/instrumentation-layout.js";
import type { AuthoredWorkflowModules } from "#internal/workflow-build/builder-support.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { mapConcurrent } from "#shared/map-concurrent.js";

interface PreparedAuthoredRuntimeInstrumentation {
  readonly kind: "directory";
  readonly moduleCodeBySlot: Readonly<Record<string, string>>;
}

export interface PreparedAuthoredRuntimeModules {
  readonly agentEntryCode: string;
  readonly authoredWorkflowModules: AuthoredWorkflowModules;
  readonly entryChunks: Readonly<Record<string, string>>;
  readonly hostBundledPackageRoots: readonly string[];
  readonly instrumentation: PreparedAuthoredRuntimeInstrumentation;
}

export async function prepareAuthoredRuntimeModules(input: {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly hostMetadata: HostBuildMetadata;
  readonly nodeSlots: Readonly<Record<string, StaticNodeSlotMap>>;
  readonly portable?: boolean;
  readonly staticResources: Readonly<Record<string, unknown>>;
}): Promise<PreparedAuthoredRuntimeModules> {
  const hostBundle = {
    tracedDependencies: collectHostTracedDependencies(input.hostMetadata),
    externalPackageRoots: new Set<string>(),
  };
  const bundledEntries =
    input.portable === true
      ? await bundleAuthoredAgentEntryForGeneration({
          agentEntryPath: input.agentEntryPath,
          appRoot: input.appRoot,
          data: "factory",
          hostBundle,
          hostMetadata: input.hostMetadata,
          nodeSlots: input.nodeSlots,
          portable: true,
          staticResources: input.staticResources,
        }).then(({ authoredWorkflowModules, code }) => ({
          agentEntryCode: code,
          authoredWorkflowModules,
          entryChunks: { [COMPILED_AGENT_ENTRY_FILE_NAME]: code },
        }))
      : await bundleAuthoredRuntimeEntriesForGeneration({
          agentEntryPath: input.agentEntryPath,
          appRoot: input.appRoot,
          hostBundle,
          hostMetadata: input.hostMetadata,
          nodeSlots: input.nodeSlots,
          staticResources: input.staticResources,
        }).then(({ authoredWorkflowModules, chunks: entryChunks }) => ({
          agentEntryCode: entryChunks[COMPILED_AGENT_ENTRY_FILE_NAME]!,
          authoredWorkflowModules,
          entryChunks,
        }));
  const layout = resolveInstrumentationLayout({ agentRoot: input.hostMetadata.agentRoot });
  const externalDependencies = input.hostMetadata.externalDependencies;
  const bundleInstrumentationModule = async (sourcePath: string): Promise<string> =>
    await bundleAuthoredModuleForGeneration(sourcePath, {
      externalDependencies,
      hostBundle,
      portable: input.portable,
    });
  const moduleCodeBySlot = Object.fromEntries(
    await mapConcurrent(Object.entries(layout.modulePathsBySlot), async ([slot, sourcePath]) => [
      slot,
      await bundleInstrumentationModule(sourcePath),
    ]),
  );
  const instrumentation = { kind: "directory", moduleCodeBySlot } as const;

  return {
    ...bundledEntries,
    hostBundledPackageRoots: [...hostBundle.externalPackageRoots].sort(),
    instrumentation,
  };
}
