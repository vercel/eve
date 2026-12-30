import type { TokenUsage } from "#shared/token-usage.js";

export function isUsageReading(count: number | undefined): count is number {
  return count !== undefined && count >= 0 && count < Infinity;
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const marketCostUsd =
    a.marketCostUsd === undefined && b.marketCostUsd === undefined
      ? undefined
      : (a.marketCostUsd ?? 0) + (b.marketCostUsd ?? 0);
  return {
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd:
      a.costUsd === undefined && b.costUsd === undefined
        ? undefined
        : (a.costUsd ?? 0) + (b.costUsd ?? 0),
    inputTokens: a.inputTokens + b.inputTokens,
    ...(marketCostUsd !== undefined && { marketCostUsd }),
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

export function sameTokenUsage(a: TokenUsage, b: TokenUsage | undefined): boolean {
  return (
    b !== undefined &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens &&
    a.costUsd === b.costUsd &&
    a.marketCostUsd === b.marketCostUsd
  );
}

export function isPositiveTokenUsage(usage: TokenUsage | undefined): usage is TokenUsage {
  return usage !== undefined && Object.values(usage).some((n) => typeof n === "number" && n > 0);
}

export function usageSince(total: TokenUsage, counted: TokenUsage | undefined): TokenUsage {
  if (counted === undefined) return total;
  const marketCostUsd =
    total.marketCostUsd === undefined
      ? undefined
      : total.marketCostUsd - (counted.marketCostUsd ?? 0);
  return {
    cacheReadTokens: total.cacheReadTokens - counted.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens - counted.cacheWriteTokens,
    costUsd: total.costUsd === undefined ? undefined : total.costUsd - (counted.costUsd ?? 0),
    inputTokens: total.inputTokens - counted.inputTokens,
    ...(marketCostUsd !== undefined && { marketCostUsd }),
    outputTokens: total.outputTokens - counted.outputTokens,
  };
}
