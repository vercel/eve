import type { HostPorts } from "#context/core-host.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export async function compiledAgentActorBindings(
  agent: SessionAgent,
  baseHostPorts: HostPorts | undefined,
) {
  const { settings } = agent;
  const baseLifecycle = baseHostPorts?.stepLifecycle;
  return {
    ...(agent.name !== undefined && { actorName: agent.name }),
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
        },
      },
    } satisfies HostPorts,
    ...(settings.limits?.maxSteps !== undefined && {
      maxStepsPerTurn: settings.limits.maxSteps,
    }),
    sessionUsageLimit: settings.limits?.sessionUsage,
  };
}
