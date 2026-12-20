import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedChannelDefinition, ResolvedConnectionDefinition } from "#compiler/types.js";
import { ContextKey, type ContextReader } from "#context/key.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { SessionAgentKey, type CompiledBundle } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export interface SubscriptionRuntimeTarget {
  readonly agentId?: string;
  readonly bundle?: CompiledBundle;
  readonly channels: readonly ResolvedChannelDefinition[];
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly connections: readonly ResolvedConnectionDefinition[];
  readonly sessionAgent?: SessionAgent;
}

export const SubscriptionRuntimeTargetKey = new ContextKey<SubscriptionRuntimeTarget>(
  "eve.subscriptions.runtimeTarget",
);

export function isCompiledBundleTarget(
  value: SubscriptionRuntimeTarget | CompiledBundle,
): value is CompiledBundle {
  return "resolvedAgent" in value;
}

export function toSubscriptionRuntimeTarget(
  value: SubscriptionRuntimeTarget | CompiledBundle,
): SubscriptionRuntimeTarget {
  if (!isCompiledBundleTarget(value)) return value;
  return {
    agentId: value.compiledArtifactsSource?.agentId ?? value.turnAgent?.id,
    bundle: value,
    channels: value.resolvedAgent.channels,
    compiledArtifactsSource: value.compiledArtifactsSource,
    connections: value.resolvedAgent.connections,
  };
}

export function resolveSubscriptionTarget(
  ctx: Pick<ContextReader, "get">,
): SubscriptionRuntimeTarget {
  const direct = ctx.get(SubscriptionRuntimeTargetKey);
  if (direct !== undefined) return direct;
  const agent = ctx.get(SessionAgentKey);
  const compiled = agent?.compiled;
  if (compiled !== undefined) {
    return {
      agentId: compiled.compiledArtifactsSource?.agentId ?? agent?.id,
      bundle: compiled,
      channels: compiled.resolvedAgent.channels,
      compiledArtifactsSource: compiled.compiledArtifactsSource,
      connections: compiled.resolvedAgent.connections,
      sessionAgent: agent,
    };
  }
  const connections =
    agent?.connections() ?? ctx.get(ConnectionRegistryKey)?.getConnections() ?? [];
  const channels = agent?.channels?.() ?? [];
  if (agent !== undefined || connections.length > 0 || channels.length > 0) {
    return {
      ...(agent !== undefined && { agentId: agent.id, sessionAgent: agent }),
      channels,
      connections,
    };
  }
  throw new Error(
    "Subscriptions require an active agent runtime with registered channels or connections.",
  );
}
