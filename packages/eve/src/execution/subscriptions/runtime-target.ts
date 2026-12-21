import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#compiler/types.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export interface SubscriptionRuntimeTarget {
  readonly agentId?: string;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly sessionAgent?: SessionAgent;
}

export const SubscriptionRuntimeTargetKey = new ContextKey<SubscriptionRuntimeTarget>(
  "eve.subscriptions.runtimeTarget",
);

export function subscriptionTargetFromAgent(
  agent: SessionAgent,
  compiledArtifactsSource?: RuntimeCompiledArtifactsSource,
): SubscriptionRuntimeTarget {
  const agentId = compiledArtifactsSource?.agentId ?? agent.source?.agentId;
  return {
    ...(agentId !== undefined && { agentId }),
    channels: agent.channels?.() ?? [],
    ...((compiledArtifactsSource ?? agent.source) !== undefined && {
      compiledArtifactsSource: compiledArtifactsSource ?? agent.source,
    }),
    connections: agent.connections() ?? [],
    sessionAgent: agent,
  };
}

export function resolveSubscriptionTarget(
  ctx: Pick<ContextReader, "get">,
): SubscriptionRuntimeTarget {
  const direct = ctx.get(SubscriptionRuntimeTargetKey);
  if (direct !== undefined) return direct;
  const agent = ctx.get(SessionAgentKey);
  const connections =
    agent?.connections() ?? ctx.get(ConnectionRegistryKey)?.getConnections() ?? [];
  const channels = agent?.channels?.() ?? [];
  if (agent !== undefined || connections.length > 0 || channels.length > 0) {
    return {
      ...(agent !== undefined && {
        ...(agent.source?.agentId !== undefined && { agentId: agent.source.agentId }),
        ...(agent.source !== undefined && { compiledArtifactsSource: agent.source }),
        sessionAgent: agent,
      }),
      channels,
      connections,
    };
  }
  throw new Error(
    "Subscriptions require an active agent runtime with registered channels or connections.",
  );
}
