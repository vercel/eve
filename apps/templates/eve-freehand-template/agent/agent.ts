import { gateway, wrapLanguageModel } from "ai";
import { defineAgent, type AgentReasoningDefinition } from "eve";

import { freehandCompaction, freehandPromptMiddleware } from "./lib/freehand.ts";

const VALID_REASONING = new Set<AgentReasoningDefinition>([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const rawModel = process.env.EVE_BENCH_MODEL?.trim() || process.env.EVE_MODEL?.trim();
const modelId = rawModel && rawModel !== "none" ? rawModel : "anthropic/claude-opus-5.5";
const rawReasoning =
  process.env.EVE_BENCH_REASONING?.trim() || process.env.EVE_REASONING?.trim() || "high";
if (!VALID_REASONING.has(rawReasoning as AgentReasoningDefinition)) {
  throw new Error(`Unsupported reasoning level: ${rawReasoning}`);
}

function resolveContextWindowTokens(id: string): number {
  const override = Number(process.env.EVE_MODEL_CONTEXT_WINDOW);
  if (Number.isFinite(override) && override > 0) return Math.trunc(override);
  if (id.startsWith("openai/gpt-6")) return 1_050_000;
  if (id.startsWith("anthropic/claude-") || id.startsWith("google/gemini-")) return 1_000_000;
  return 200_000;
}

const model = wrapLanguageModel({
  model: gateway(modelId),
  middleware: freehandPromptMiddleware,
});

export default defineAgent({
  model,
  modelContextWindowTokens: resolveContextWindowTokens(modelId),
  reasoning: rawReasoning as AgentReasoningDefinition,
  defaultTools: false,
  experimental: {
    compaction: freehandCompaction,
  },
});
