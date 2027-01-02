import type { TokenUsage, UsageByModel } from "#shared/token-usage.js";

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

export function addUsageByModel(
  a: UsageByModel | undefined,
  b: UsageByModel | undefined,
): UsageByModel | undefined {
  if (a === undefined && b === undefined) return undefined;
  const merged: Record<string, TokenUsage> = {};
  if (a !== undefined) {
    for (const [modelId, usage] of Object.entries(a)) {
      merged[modelId] = usage;
    }
  }
  if (b !== undefined) {
    for (const [modelId, usage] of Object.entries(b)) {
      const existing = merged[modelId];
      merged[modelId] = existing === undefined ? usage : addTokenUsage(existing, usage);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function usageByModelSince(
  total: UsageByModel | undefined,
  counted: UsageByModel | undefined,
): UsageByModel | undefined {
  if (total === undefined) return undefined;
  const delta: Record<string, TokenUsage> = {};
  for (const [modelId, usage] of Object.entries(total)) {
    const previous = counted?.[modelId];
    const diff = usageSince(usage, previous);
    const changed =
      diff.inputTokens > 0 ||
      diff.outputTokens > 0 ||
      diff.cacheReadTokens > 0 ||
      diff.cacheWriteTokens > 0 ||
      (diff.costUsd !== undefined && (diff.costUsd > 0 || previous?.costUsd === undefined)) ||
      (diff.marketCostUsd !== undefined &&
        (diff.marketCostUsd > 0 || previous?.marketCostUsd === undefined));
    if (changed) delta[modelId] = diff;
  }
  return Object.keys(delta).length > 0 ? delta : undefined;
}

export function sameUsageByModel(
  a: UsageByModel | undefined,
  b: UsageByModel | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const usageA = a[key];
    if (usageA === undefined || !sameTokenUsage(usageA, b[key])) return false;
  }
  return true;
}
