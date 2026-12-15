import type { HostPorts } from "#context/core-host.js";
import { AgentIdentityKey, type AgentIdentity } from "#context/keys.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export async function compiledAgentActorBindings(
  agent: SessionAgent,
  baseHostPorts: HostPorts | undefined,
) {
  const { settings } = agent;
  const baseLifecycle = baseHostPorts?.stepLifecycle;
  const defaultModelId = agent.compiled?.turnAgent.model?.id;
  const agentIdentity: AgentIdentity = {
    ...(defaultModelId !== undefined && { defaultModelId }),
    id: agent.id,
    ...(agent.name !== undefined && { name: agent.name }),
    ...(agent.nodeId !== undefined && { nodeId: agent.nodeId }),
  };
  return {
    ...(agent.name !== undefined && { actorName: agent.name }),
    agentIdentity,
    cacheScope: agent.id,
    defaultSettings: {
      compactionModel: settings.compaction?.model,
      reasoning: settings.reasoning,
      thresholdPercent: settings.compaction?.thresholdPercent,
    },
    eagerToolExecution: settings.eagerToolExecution === true,
    harness: await agent.harness(),
    hostPorts: {
      ...baseHostPorts,
      stepLifecycle: {
        ...baseLifecycle,
        seedContext(ctx) {
          baseLifecycle?.seedContext?.(ctx);
          ctx.set(SessionAgentKey, agent);
          ctx.setVirtualContext(AgentIdentityKey, agentIdentity);
        },
      },
    } satisfies HostPorts,
    sessionUsageLimit: settings.limits?.sessionUsage,
  };
}
