import type { CompiledAgentManifest, CompiledSubagentNode } from "#compiler/manifest.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { resolveSchedules } from "#runtime/schedules/resolve-schedule.js";
import type { ResolvedScheduleDefinition } from "#runtime/types.js";

export interface AgentInfoManifestData {
  readonly manifest: CompiledAgentManifest;
  readonly schedules: readonly ResolvedScheduleDefinition[];
}

export async function loadAgentInfoManifestData(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<AgentInfoManifestData> {
  const manifest = await loadCompiledManifest({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  const schedules = await resolveSchedules({
    manifest,
  });

  return {
    manifest,
    schedules,
  };
}

export type { CompiledAgentManifest, CompiledSubagentNode, ResolvedScheduleDefinition };
