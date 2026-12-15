import { defineAgent, type DefinedAgent } from "eve";
import { mockModel } from "eve/evals";

import { SERVED_VERSION } from "../version.js";

const prefix = SERVED_VERSION === "1" ? "served" : `served-v${SERVED_VERSION}`;

const agent: DefinedAgent = defineAgent({
  model: mockModel(async ({ lastUserMessage }) => `${prefix}:${lastUserMessage ?? ""}`),
  modelContextWindowTokens: 1_000_000,
});

export default agent;
