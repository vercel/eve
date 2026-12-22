import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import { loadHostMetadata } from "#compiler/resolve/bundled-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import type { ResolvedScheduleDefinition } from "#compiler/types.js";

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
