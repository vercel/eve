import { decideWithTracing } from "#instrumentation/decide.js";
import { recordUsage } from "#harness/usage-sink.js";
import { extractProviderCosts } from "#shared/provider-cost.js";
import type { DecisionOptions, DecisionQuestion, DecisionResult } from "#ai/decision-types.js";

export type DecisionPurpose = "model-selection" | "tool-approval" | "agent-routing" | "custom";

export async function decideFor<const Questions extends Readonly<Record<string, DecisionQuestion>>>(
  purpose: DecisionPurpose,
  options: DecisionOptions<Questions>,
): Promise<DecisionResult<Questions>> {
  const result = await decideWithTracing(options, purpose);
  await recordUsage(
    {
      ...extractProviderCosts(result.providerMetadata),
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    },
    { kind: "decision" },
  );
  return {
    answers: result.answers,
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      totalTokens: result.usage.totalTokens,
    },
  };
}
