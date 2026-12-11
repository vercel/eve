import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  SessionUsageLimit,
} from "#shared/agent-definition.js";

export interface AgentSettingsFields {
  readonly compactionModel?: RuntimeModelReference;
  readonly compactionThresholdPercent?: number;
  readonly sessionTimeoutMs?: number | false;
  readonly sessionUsage?: () => SessionUsageLimit | false | undefined;
  readonly modelCallsPerStep?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export function settingsOf(fields: AgentSettingsFields): SessionAgentSettings {
  let sessionUsage: { readonly limit: SessionUsageLimit | undefined } | undefined;
  return {
    compaction: {
      model: fields.compactionModel,
      thresholdPercent: fields.compactionThresholdPercent,
    },
    limits: {
      sessionTimeoutMs: fields.sessionTimeoutMs,
      get sessionUsage() {
        if (sessionUsage === undefined) {
          const limit = fields.sessionUsage?.();
          sessionUsage = { limit: limit === false ? () => false : limit };
        }
        return sessionUsage.limit;
      },
    },
    modelCallsPerStep: fields.modelCallsPerStep,
    reasoning: fields.reasoning,
    retention: fields.retention,
  };
}
