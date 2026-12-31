import type { ResolvedScheduleDefinition } from "#compiler/types.js";
import {
  loadHostMetadata,
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { resolveSchedulesFromConfig } from "#schedules/runtime/resolve-schedule.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";

export interface AgentInfoData {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly hostMetadata: HostBuildMetadata;
  readonly schedules: readonly ResolvedScheduleDefinition[];
}

export async function loadAgentInfoData(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<AgentInfoData> {
  const agent = await resolveSessionAgentFromSource({
    compiledArtifactsSource: input.compiledArtifactsSource,
    origin: "direct",
  });
  const hostMetadata =
    agent.hostMetadata ??
    (await loadHostMetadata({
      compiledArtifactsSource: input.compiledArtifactsSource,
      origin: "direct",
    }));

  return {
    agentConfig: agent.config!,
    hostMetadata,
    schedules: resolveSchedulesFromConfig(agent.config?.schedules, agent.name ?? agent.id),
  };
}

export type { HostBuildMetadata, ResolvedScheduleDefinition };
