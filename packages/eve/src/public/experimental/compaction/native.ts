import {
  type CompactionContext,
  DEFAULT_COMPACTION_THRESHOLD,
  nativeCompactionOf,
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
 * (OpenAI's Responses API), it runs that. On any other model it throws on the first turn, so a
 * run never silently goes without compaction or mixes native compaction with summaries.
 * `defaultCompaction()` is this plus a text summary when native compaction fails or can't run.
 *
 * ```ts
 * experimental: {
 *   compaction: nativeCompaction({ threshold: 0.8 }),
 * },
 * ```
 */
export function nativeCompaction(
  options: NativeCompactionOptions = {},
): (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined> {
  const fraction = options.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  assertThreshold(fraction);
  return async (ctx) => {
    const native = nativeCompactionOf(ctx);
    if (native === undefined) {
      throw new Error(
        `nativeCompaction() needs a model with its own compaction, an OpenAI Responses model, and ${ctx.model.provider}/${ctx.model.modelId} has none. Use defaultCompaction() or textCompaction() with this model.`,
      );
    }
    return await native.compact(ctx, fraction);
  };
}
