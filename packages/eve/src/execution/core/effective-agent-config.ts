import type { ContextReader } from "#context/key.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import type {
  AgentLimitsDefinition,
  AgentReasoningDefinition,
  RuntimeModelReference,
} from "#shared/agent-definition.js";

export interface AgentSettings {
  readonly compactionModel?: RuntimeModelReference;
  readonly interactionTimeoutMs?: number | false;
  readonly reasoning?: AgentReasoningDefinition;
  readonly thresholdPercent?: number;
}

export function agentSettings(step: {
  readonly config?: { readonly defaultSettings?: AgentSettings };
  readonly ctx: Pick<ContextReader, "get" | "require">;
}): AgentSettings {
  const config = step.ctx.get(DynamicSubagentAgentConfigKey);
  if (config !== undefined) {
    return {
      compactionModel: config.compaction?.model,
      interactionTimeoutMs: config.limits?.interactionTimeoutMs,
      reasoning: config.reasoning,
      thresholdPercent: config.compaction?.thresholdPercent,
    };
  }
  return step.config?.defaultSettings ?? {};
}

export function agentLimits(
  agent: {
    readonly settings: {
      readonly limits?: Pick<AgentLimitsDefinition, "interactionTimeoutMs" | "sessionTimeoutMs">;
    };
  },
  ctx: Pick<ContextReader, "get">,
): Pick<AgentLimitsDefinition, "interactionTimeoutMs" | "sessionTimeoutMs"> | undefined {
  const config = ctx.get(DynamicSubagentAgentConfigKey);
  return config === undefined ? agent.settings.limits : config.limits;
}
