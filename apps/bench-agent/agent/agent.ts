import { defineAgent, type AgentReasoningDefinition } from "eve";
import {
  createCompactionHarness,
  createCompletionReviewHarness,
  defineHarness,
  nativeCompaction,
  referenceCompaction,
  textCompaction,
  type Harness,
} from "eve/experimental/harness";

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

const VALID_COMPACTION_STRATEGIES = new Set([
  "default",
  "text",
  "text-bottom",
  "reference",
  "native",
]);

function positiveNumber(name: string, max?: number): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (max !== undefined && value > max)) {
    throw new Error(`Unsupported ${name}: ${raw}`);
  }
  return value;
}

const rawStrategy = process.env.EVE_BENCH_COMPACTION_STRATEGY?.trim() || undefined;
if (rawStrategy && !VALID_COMPACTION_STRATEGIES.has(rawStrategy)) {
  throw new Error(`Unsupported EVE_BENCH_COMPACTION_STRATEGY: ${rawStrategy}`);
}
const contextWindowTokens = positiveNumber("EVE_BENCH_CONTEXT_WINDOW_TOKENS");
if (contextWindowTokens !== undefined && !Number.isInteger(contextWindowTokens)) {
  throw new Error(`Unsupported EVE_BENCH_CONTEXT_WINDOW_TOKENS: ${contextWindowTokens}`);
}
const threshold = positiveNumber("EVE_BENCH_COMPACTION_THRESHOLD", 1);

function compactionHarnessFor(strategy: string | undefined): Harness | undefined {
  switch (strategy) {
    case undefined:
      return undefined;
    case "default":
      return createCompactionHarness(threshold === undefined ? undefined : { threshold });
    case "text":
      return textCompaction(threshold === undefined ? undefined : { threshold });
    case "text-bottom":
      return textCompaction({
        placement: "bottom",
        ...(threshold !== undefined && { threshold }),
      });
    case "reference":
      return referenceCompaction(threshold === undefined ? undefined : { threshold });
    case "native":
      return nativeCompaction(threshold === undefined ? undefined : { threshold });
    default:
      throw new Error(`Unsupported EVE_BENCH_COMPACTION_STRATEGY: ${strategy}`);
  }
}

const compactionHarness = compactionHarnessFor(rawStrategy);

export default defineAgent({
  model,
  reasoning: rawReasoning as AgentReasoningDefinition,
  modelContextWindowTokens: contextWindowTokens,
  compaction: threshold === undefined ? undefined : { threshold },
  experimental: {
    harness: defineHarness([
      createCompletionReviewHarness(),
      ...(compactionHarness === undefined ? [] : [compactionHarness]),
    ]),
  },
});
