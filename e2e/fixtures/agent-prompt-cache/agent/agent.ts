import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent } from "eve";

const config = e2eAgentConfig();
const baseConfig = {
  ...config,
  reasoning: "high" as const,
  limits: {
    sessionUsage: ({ window }: { window: { inputTokens: number; cacheReadTokens: number } }) =>
      window.inputTokens - window.cacheReadTokens >= 300_000,
  },
};

// Measure Anthropic cache reuse through its native provider.
export default defineAgent(
  typeof config.model === "string" && config.model.startsWith("anthropic/")
    ? {
        ...baseConfig,
        modelOptions: {
          providerOptions: { gateway: { only: ["anthropic"] } },
        },
      }
    : baseConfig,
);
