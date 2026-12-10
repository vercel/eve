import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { AgentReasoningDefinition } from "#shared/agent-definition.js";

export interface AgentSessionRuntimeOverrides {
  readonly model?: RuntimeModelReference;
  readonly reasoning?: AgentReasoningDefinition;
}
