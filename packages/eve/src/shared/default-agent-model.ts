import type { AgentReasoningDefinition } from "./agent-definition.js";

export const DEFAULT_AGENT_MODEL_ID = "google/gemini-helium";
export const DEFAULT_AGENT_REASONING = "medium";

export function resolveInitAgentSettings(options: {
  model?: string;
  reasoning?: AgentReasoningDefinition;
}): { model: string; reasoning: AgentReasoningDefinition | undefined } {
  return {
    model: options.model ?? DEFAULT_AGENT_MODEL_ID,
    reasoning:
      options.reasoning ?? (options.model === undefined ? DEFAULT_AGENT_REASONING : undefined),
  };
}
