import type { LanguageModel, ProviderMetadata } from "ai";

import type { HarnessStepResult } from "#harness/step-hooks.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import { turnUsage } from "#harness/session-usage.js";
import { formatLanguageModelGatewayId } from "#internal/runtime-model.js";
import type { Step } from "#harness/step/context.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { addTokenUsage, sameTokenUsage } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";

export type TokenUsageDelta = Partial<TokenUsage>;
export function gatewayModelId(model: LanguageModel): string | undefined {
  try {
    return formatLanguageModelGatewayId(model);
  } catch {
    return undefined;
  }
}

export function extractTokenUsageDelta(input: {
  readonly costUsd: number | undefined;
  readonly usage: HarnessStepResult["usage"] | undefined;
}): TokenUsageDelta | undefined {
  const usage = input.usage;
  if (usage === undefined && input.costUsd === undefined) {
    return undefined;
  }

  return {
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    costUsd: input.costUsd,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
  };
}

export function extractGatewayCostUsd(
  providerMetadata: ProviderMetadata | undefined,
): number | undefined {
  const gateway = readGatewayMetadata(providerMetadata);
  const cost = gateway?.cost;
  if (typeof cost === "number" && Number.isFinite(cost)) {
    return cost;
  }
  if (typeof cost === "string") {
    const parsed = Number(cost);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function readGatewayMetadata(
  providerMetadata: ProviderMetadata | undefined,
): ProviderMetadata[string] | undefined {
  const gateway = providerMetadata?.gateway;
  return gateway && typeof gateway === "object" && !Array.isArray(gateway) ? gateway : undefined;
}

export function modelUsageRecorder(
  step: Step,
  input: { readonly model: LanguageModel; readonly tools: number },
): (options?: { readonly ifChanged?: true; readonly pendingUsage?: Usage }) => Promise<void> {
  const { setAttributes } = step.config;
  if (setAttributes === undefined) return async () => {};
  const turnId = activeTurnId(step.position());
  const before = turnUsage(step.view().projection.view, turnId);
  const model = gatewayModelId(input.model);
  return async (options) => {
    const base = turnUsage(step.view().projection.view, turnId);
    const usage =
      options?.pendingUsage === undefined ? base : addTokenUsage(base, options.pendingUsage);
    if (options?.ifChanged && sameTokenUsage(usage, before)) return;
    await setAttributes({
      "$eve.model": model,
      "$eve.input_tokens": usage.inputTokens,
      "$eve.output_tokens": usage.outputTokens,
      "$eve.cache_read_tokens": usage.cacheReadTokens,
      "$eve.cache_write_tokens": usage.cacheWriteTokens,
      "$eve.cost_usd": usage.costUsd,
      "$eve.tool_count": input.tools,
    });
  };
}
