import { defineAgent, type AgentReasoningDefinition } from "eve";
import {
  defaultCompaction,
  nativeCompaction,
  referenceCompaction,
  textCompaction,
} from "eve/experimental/compaction";

const VALID_REASONING = new Set<AgentReasoningDefinition>([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const rawModel = process.env.EVE_BENCH_MODEL?.trim();
const model = rawModel && rawModel !== "none" ? rawModel : "anthropic/claude-sonnet-5.5";
const rawReasoning = process.env.EVE_BENCH_REASONING?.trim() || "high";
if (!VALID_REASONING.has(rawReasoning as AgentReasoningDefinition)) {
  throw new Error(`Unsupported EVE_BENCH_REASONING: ${rawReasoning}`);
}

const COMPACTION_STRATEGIES = {
  default: defaultCompaction,
  text: textCompaction,
  "text-bottom": (options: { threshold?: number }) =>
    textCompaction({ ...options, placement: "bottom" }),
  reference: referenceCompaction,
  native: nativeCompaction,
};

function positiveNumber(name: string, max?: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (max !== undefined && value > max)) {
    throw new Error(`Unsupported ${name}: ${raw}`);
  }
  return value;
}

const rawStrategy = process.env.EVE_BENCH_COMPACTION_STRATEGY?.trim();
if (rawStrategy && !Object.hasOwn(COMPACTION_STRATEGIES, rawStrategy)) {
  throw new Error(`Unsupported EVE_BENCH_COMPACTION_STRATEGY: ${rawStrategy}`);
}
const contextWindowTokens = positiveNumber("EVE_BENCH_CONTEXT_WINDOW_TOKENS");
if (contextWindowTokens !== undefined && !Number.isInteger(contextWindowTokens)) {
  throw new Error(`Unsupported EVE_BENCH_CONTEXT_WINDOW_TOKENS: ${contextWindowTokens}`);
}
const threshold = positiveNumber("EVE_BENCH_COMPACTION_THRESHOLD", 1);

export default defineAgent({
  model,
  reasoning: rawReasoning as AgentReasoningDefinition,
  modelContextWindowTokens: contextWindowTokens,
  experimental: rawStrategy
    ? {
        compaction: COMPACTION_STRATEGIES[rawStrategy as keyof typeof COMPACTION_STRATEGIES](
          threshold === undefined ? {} : { threshold },
        ),
      }
    : undefined,
});
