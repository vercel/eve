import type { LanguageModel, LanguageModelUsage, ProviderMetadata } from "ai";

import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { usageOf } from "#harness/facts.js";
import {
  activeTurnId,
  type SessionView,
  type TurnPosition,
} from "#harness/session-machine/view.js";
import { turnUsage } from "#harness/session-usage.js";
import type { KernelConfig } from "#harness/types.js";
import { formatLanguageModelGatewayId } from "#internal/runtime-model.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { isNonEmptyString, isObject } from "#shared/guards.js";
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
  const { usage } = input;
  if (usage === undefined && input.costUsd === undefined) return undefined;
  return {
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    costUsd: input.costUsd,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
  };
}

export function runUsageOf(input: {
  readonly costUsd: number | undefined;
  readonly usage: LanguageModelUsage | undefined;
}): Usage | undefined {
  const { usage } = input;
  if (usage === undefined && input.costUsd === undefined) return undefined;
  return usageOf({
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    costUsd: input.costUsd,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
  });
}

export function extractGatewayCostUsd(
  providerMetadata: ProviderMetadata | undefined,
): number | undefined {
  const cost = readGatewayMetadata(providerMetadata)?.cost;
  if (typeof cost === "number" && Number.isFinite(cost)) return cost;
  if (typeof cost === "string") {
    const parsed = Number(cost);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function readGatewayGenerationId(
  providerMetadata: ProviderMetadata | undefined,
): string | undefined {
  const generationId = readGatewayMetadata(providerMetadata)?.generationId;
  return typeof generationId === "string" && generationId.length > 0 ? generationId : undefined;
}

export function readResponseModelId(step: {
  readonly providerMetadata: ProviderMetadata | undefined;
  readonly response?: { readonly modelId?: string };
}): string | undefined {
  const routing = readGatewayMetadata(step.providerMetadata)?.routing;
  const servedSlug = isObject(routing) ? routing.canonicalSlug : undefined;
  if (isNonEmptyString(servedSlug)) return servedSlug;
  const modelId = step.response?.modelId;
  return isNonEmptyString(modelId) ? modelId : undefined;
}

function readGatewayMetadata(
  providerMetadata: ProviderMetadata | undefined,
): ProviderMetadata[string] | undefined {
  const gateway = providerMetadata?.gateway;
  return gateway && typeof gateway === "object" && !Array.isArray(gateway) ? gateway : undefined;
}

export function modelUsageRecorder(
  input: {
    readonly position: () => TurnPosition;
    readonly setAttributes?: KernelConfig["setAttributes"];
    readonly view: () => SessionView;
  },
  model: LanguageModel,
): (options: {
  readonly ifChanged?: true;
  readonly pendingUsage?: Usage;
  readonly tools: number;
}) => Promise<void> {
  const { setAttributes } = input;
  if (setAttributes === undefined) return async () => {};
  const turnId = activeTurnId(input.position());
  const before = turnUsage(input.view().projection.view, turnId);
  const modelId = gatewayModelId(model);
  return async (options) => {
    const base = turnUsage(input.view().projection.view, turnId);
    const usage =
      options.pendingUsage === undefined ? base : addTokenUsage(base, options.pendingUsage);
    if (options.ifChanged && sameTokenUsage(usage, before)) return;
    await setAttributes({
      "$eve.model": modelId,
      "$eve.input_tokens": usage.inputTokens,
      "$eve.output_tokens": usage.outputTokens,
      "$eve.cache_read_tokens": usage.cacheReadTokens,
      "$eve.cache_write_tokens": usage.cacheWriteTokens,
      "$eve.cost_usd": usage.costUsd,
      "$eve.tool_count": options.tools,
    });
  };
}
