import {
  type CompactionContext,
  DEFAULT_COMPACTION_THRESHOLD,
  nativeCompactionOf,
  withStrategyName,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { assertThreshold } from "./budget.js";

/** What `nativeCompaction()` can change. */
export interface NativeCompactionOptions {
  /** The fraction of the context window at which it compacts. Defaults to 0.9. */
  readonly threshold?: number;
}

/**
 * The model's own compaction, with no fallback: on a model that compacts its history itself
 * (OpenAI's Responses API), it runs that. On any other model it keeps the history as it is, so a
 * run never mixes native compaction with summaries. `defaultCompaction()` is this plus a text
 * summary when native compaction fails or can't run.
 *
 * ```ts
 * experimental: {
 *   compaction: nativeCompaction({ threshold: 0.8 }),
 * },
 * ```
 */
export function nativeCompaction(options: NativeCompactionOptions = {}): ((
  ctx: CompactionContext,
) => Promise<readonly StoredHistoryMessage[] | undefined>) & {
  readonly strategyName: string;
} {
  const fraction = options.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  assertThreshold(fraction);
  return withStrategyName(
    async (ctx: CompactionContext) => await nativeCompactionOf(ctx)?.compact(ctx, fraction),
    "native",
  );
}
