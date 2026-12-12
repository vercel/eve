import { defineAgent, type DefinedAgent } from "eve";
import { mockModel } from "eve/evals";

const agent: DefinedAgent = defineAgent({
  model: mockModel(async ({ lastUserMessage }) => `served:${lastUserMessage ?? ""}`),
  modelContextWindowTokens: 1_000_000,
});

export default agent;
