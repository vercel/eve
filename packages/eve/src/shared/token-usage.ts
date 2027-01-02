/** Provider-reported token usage and optional model token cost totals. */
export interface TokenUsage {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number | undefined;
  marketCostUsd?: number | undefined;
}

export type UsageByModel = Readonly<Record<string, TokenUsage>>;

export interface AttributedUsage extends TokenUsage {
  readonly byModel?: UsageByModel | undefined;
}
