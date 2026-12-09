import type { ContextReader } from "#context/key.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import { sessionAgent } from "#definitions/agent.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { AgentLimitsDefinition, AgentReasoningDefinition } from "#shared/agent-definition.js";

export interface AgentSettings {
  readonly compactionModel?: RuntimeModelReference;
  readonly reasoning?: AgentReasoningDefinition;
  readonly thresholdPercent?: number;
}

export function agentSettings(step: {
  readonly ctx: Pick<ContextReader, "get" | "require">;
}): AgentSettings {
  const config = step.ctx.get(DynamicSubagentAgentConfigKey);
  if (config !== undefined) {
    return {
      compactionModel: config.compaction?.model,
      reasoning: config.reasoning,
      thresholdPercent: config.compaction?.thresholdPercent,
    };
  }
  const { settings } = sessionAgent(step.ctx);
  return {
    compactionModel: settings.compaction?.model,
    reasoning: settings.reasoning,
    thresholdPercent: settings.compaction?.thresholdPercent,
  };
}

export function agentLimits(
  agent: Pick<SessionAgent, "settings">,
  ctx: Pick<ContextReader, "get">,
): Pick<AgentLimitsDefinition, "sessionTimeoutMs"> | undefined {
  const config = ctx.get(DynamicSubagentAgentConfigKey);
  return config === undefined ? agent.settings.limits : config.limits;
}
