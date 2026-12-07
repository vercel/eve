import "#runtime/register-eve-host.js";
import { resolvedCoreHost } from "#execution/core-host.js";
import { recordUsage } from "#harness/usage-sink.js";
import { extractGatewayCostUsd } from "#execution/model-port/call/usage.js";
import type { DecisionOptions, DecisionQuestion, DecisionResult } from "#ai/decision-types.js";

export type DecisionPurpose = "model-selection" | "tool-approval" | "agent-routing" | "custom";

/** Decide typed questions about shared state using eve's model authentication. */
export function decide<const Questions extends Readonly<Record<string, DecisionQuestion>>>(
  options: DecisionOptions<Questions>,
): Promise<DecisionResult<Questions>> {
  return decideFor("custom", options);
}

export async function decideFor<const Questions extends Readonly<Record<string, DecisionQuestion>>>(
  purpose: DecisionPurpose,
  options: DecisionOptions<Questions>,
): Promise<DecisionResult<Questions>> {
  const result = (await resolvedCoreHost().decideRunner(
    options,
    purpose,
  )) as DecisionResult<Questions> & { readonly providerMetadata?: import("ai").ProviderMetadata };
  await recordUsage(
    {
      costUsd: extractGatewayCostUsd(result.providerMetadata),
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
