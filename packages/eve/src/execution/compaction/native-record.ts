import type { ModelMessage } from "ai";

import {
  type CompactionContext,
  estimateRatioOf,
  isRecompacting,
  nativeCompactionOf,
  summaryRatioOf,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

export function keepNativeRecord(
  recordAt: (messages: readonly ModelMessage[]) => number,
): (
  summarize: (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined>,
) => (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined> {
  return (summarize) => async (ctx) => {
    const at = recordAt(ctx.history);
    if (at === -1) return await summarize(ctx);
    const kept = ctx.history.slice(0, at + 1);
    const rest = ctx.history.slice(at + 1);
    if (rest.length === 0) return undefined;
    const keptTokens = ctx.estimate(kept);
    const nativeCompaction = nativeCompactionOf(ctx);
    const summarized = await summarize(
      withCompactionInternals(
        {
          ...ctx,
          fixedTokens: ctx.fixedTokens + keptTokens,
          history: rest,
          tokens: Math.max(0, ctx.tokens - keptTokens),
        } satisfies CompactionContext,
        {
          estimateRatio: estimateRatioOf(ctx),
          ...(nativeCompaction !== undefined && { nativeCompaction }),
          recompacting: isRecompacting(ctx),
          summaryRatio: summaryRatioOf(ctx),
        },
      ),
    );
    return summarized === undefined ? undefined : [...kept, ...summarized];
  };
}
