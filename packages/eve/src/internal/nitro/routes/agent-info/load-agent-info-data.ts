import type { HostBuildMetadata } from "#compiler/host-metadata.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";
import { loadHostMetadata } from "#runtime/loaders/bundled-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { ResolvedScheduleDefinition } from "#runtime/types.js";

export interface AgentInfoData {
  readonly graph: ResolvedAgentGraphBundle;
  readonly hostMetadata: HostBuildMetadata;
  readonly schedules: readonly ResolvedScheduleDefinition[];
}

export async function loadAgentInfoData(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<AgentInfoData> {
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  const hostMetadata =
    bundle.hostMetadata ??
    (await loadHostMetadata({ compiledArtifactsSource: input.compiledArtifactsSource }));

  return {
    graph: bundle.graph,
    hostMetadata,
    schedules: [...(bundle.resolvedAgent.schedules ?? [])],
  };
}

export type { HostBuildMetadata, ResolvedScheduleDefinition };
