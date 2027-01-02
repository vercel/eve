/** Provider-reported token usage and optional model token cost totals. */
export interface TokenUsage {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number | undefined;
  marketCostUsd?: number | undefined;
}

/** Provider-reported token usage keyed by model identifier. */
export type UsageByModel = Readonly<Record<string, TokenUsage>>;
