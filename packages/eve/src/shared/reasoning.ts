export const EXPLICIT_REASONING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

/** Explicit provider-agnostic reasoning effort (excluding `"provider-default"`). */
export type ExplicitReasoningLevel = (typeof EXPLICIT_REASONING_LEVELS)[number];

/**
 * Provider-agnostic reasoning effort forwarded to the AI SDK model call.
 * The AI SDK's `max` level is not supported yet: eve's manifest and agent info list the levels.
 */
export type AgentReasoningDefinition = "provider-default" | ExplicitReasoningLevel;
