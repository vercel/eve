import { defineAgent, type DefinedAgent } from "eve";
import { mockModel } from "eve/evals";

import { e2eAgentConfig } from "@eve-e2e/config";

const agent: DefinedAgent = defineAgent({
  ...e2eAgentConfig(),
  model: mockModel(async ({ lastUserMessage }) => `host:${lastUserMessage ?? ""}`),
  modelContextWindowTokens: 1_000_000,
});

export default agent;
