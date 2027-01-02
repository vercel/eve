import type { AttributedUsage, TokenUsage, UsageByModel } from "#shared/token-usage.js";

export function isUsageReading(count: number | undefined): count is number {
  return count !== undefined && count >= 0 && count < Infinity;
}

export function flatTokenUsage(usage: AttributedUsage): TokenUsage {
  return {
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    ...(usage.costUsd !== undefined && { costUsd: usage.costUsd }),
    inputTokens: usage.inputTokens,
    ...(usage.marketCostUsd !== undefined && { marketCostUsd: usage.marketCostUsd }),
    outputTokens: usage.outputTokens,
  };
}

export function withUsageByModel(
  usage: TokenUsage,
  byModel: UsageByModel | undefined,
): AttributedUsage {
  const flat = flatTokenUsage(usage);
  return byModel !== undefined && Object.keys(byModel).length > 0 ? { ...flat, byModel } : flat;
}

function addFlatTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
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

export function addTokenUsage(a: AttributedUsage, b: AttributedUsage): AttributedUsage {
  const total = addFlatTokenUsage(a, b);
  const byModel = addUsageByModel(a.byModel, b.byModel);
  return byModel !== undefined ? { ...total, byModel } : total;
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

function flatUsageSince(total: TokenUsage, counted: TokenUsage | undefined): TokenUsage {
  if (counted === undefined) return flatTokenUsage(total);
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

export function usageSince(
  total: AttributedUsage,
  counted: AttributedUsage | undefined,
): AttributedUsage {
  if (counted === undefined) return total;
  const diff = flatUsageSince(total, counted);
  const byModel = usageByModelSince(total.byModel, counted.byModel);
  return byModel !== undefined ? { ...diff, byModel } : diff;
}

const FORBIDDEN_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const COST_SUMMATION_EPSILON = 1e-12;

export function isSafeModelId(modelId: string): boolean {
  return modelId.length > 0 && !FORBIDDEN_MODEL_KEYS.has(modelId);
}

export function addUsageByModel(
  a: UsageByModel | undefined,
  b: UsageByModel | undefined,
): UsageByModel | undefined {
  if (a === undefined && b === undefined) return undefined;
  const merged = Object.create(null) as Record<string, TokenUsage>;
  if (a !== undefined) {
    for (const [modelId, usage] of Object.entries(a)) {
      if (!isSafeModelId(modelId)) continue;
      merged[modelId] = flatTokenUsage(usage);
    }
  }
  if (b !== undefined) {
    for (const [modelId, usage] of Object.entries(b)) {
      if (!isSafeModelId(modelId)) continue;
      const existing = merged[modelId];
      merged[modelId] =
        existing === undefined ? flatTokenUsage(usage) : addFlatTokenUsage(existing, usage);
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function usageByModelSince(
  total: UsageByModel | undefined,
  counted: UsageByModel | undefined,
): UsageByModel | undefined {
  if (total === undefined) return undefined;
  const delta = Object.create(null) as Record<string, TokenUsage>;
  for (const [modelId, usage] of Object.entries(total)) {
    if (!isSafeModelId(modelId)) continue;
    const previous =
      counted !== undefined && Object.hasOwn(counted, modelId) ? counted[modelId] : undefined;
    const diff = flatUsageSince(usage, previous);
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

export function validateUsageByModel(
  total: TokenUsage,
  byModel: UsageByModel | undefined,
): { readonly ok: true; readonly byModel?: UsageByModel } | { readonly ok: false } {
  if (byModel === undefined) return { ok: true };
  const clean = Object.create(null) as Record<string, TokenUsage>;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let hasCost = false;
  let marketCostUsd = 0;
  let hasMarketCost = false;
  let count = 0;

  for (const [modelId, spent] of Object.entries(byModel)) {
    if (!isSafeModelId(modelId)) return { ok: false };
    if (
      !isUsageReading(spent.inputTokens) ||
      !isUsageReading(spent.outputTokens) ||
      !isUsageReading(spent.cacheReadTokens) ||
      !isUsageReading(spent.cacheWriteTokens) ||
      (spent.costUsd !== undefined && !isUsageReading(spent.costUsd)) ||
      (spent.marketCostUsd !== undefined && !isUsageReading(spent.marketCostUsd))
    ) {
      return { ok: false };
    }
    if (!isPositiveTokenUsage(spent)) continue;
    clean[modelId] = spent;
    inputTokens += spent.inputTokens;
    outputTokens += spent.outputTokens;
    cacheReadTokens += spent.cacheReadTokens;
    cacheWriteTokens += spent.cacheWriteTokens;
    if (spent.costUsd !== undefined) {
      costUsd += spent.costUsd;
      hasCost = true;
    }
    if (spent.marketCostUsd !== undefined) {
      marketCostUsd += spent.marketCostUsd;
      hasMarketCost = true;
    }
    count += 1;
  }

  if (count === 0) return { ok: true };
  if (
    inputTokens > total.inputTokens ||
    outputTokens > total.outputTokens ||
    cacheReadTokens > total.cacheReadTokens ||
    cacheWriteTokens > total.cacheWriteTokens
  ) {
    return { ok: false };
  }
  const baseTolerance = COST_SUMMATION_EPSILON * Math.max(1, count);
  if (hasCost) {
    if (total.costUsd === undefined) {
      if (costUsd > 0) return { ok: false };
    } else if (costUsd > total.costUsd + Math.max(baseTolerance, Math.abs(total.costUsd) * 1e-12)) {
      return { ok: false };
    }
  }
  if (hasMarketCost) {
    if (total.marketCostUsd === undefined) {
      if (marketCostUsd > 0) return { ok: false };
    } else if (
      marketCostUsd >
      total.marketCostUsd + Math.max(baseTolerance, Math.abs(total.marketCostUsd) * 1e-12)
    ) {
      return { ok: false };
    }
  }
  return { byModel: clean, ok: true };
}
