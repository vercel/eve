import { createLogger } from "#context/logging.js";
import {
  type CompactionContext,
  DEFAULT_COMPACTION_THRESHOLD,
  nativeCompactionOf,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { belowThreshold, thresholdTokens } from "./budget.js";
import { nativeCompaction } from "./native.js";
import { textCompaction, type TextCompactionOptions } from "./text.js";

const log = /*#__PURE__*/ createLogger("harness.compaction");

/** The options of `defaultCompaction()`: what `textCompaction()` takes, except where the summary goes. */
export type DefaultCompactionOptions = Omit<TextCompactionOptions, "placement">;

/**
 * eve's default compaction, what runs when an agent sets none and what `below()` runs. On a model
 * with its own compaction (OpenAI's) it uses that, and it falls back to `textCompaction()` when
 * the model's call fails. On any other model, or when `model` or `instructions` are set, it runs
 * `textCompaction()`.
 *
 * ```ts
 * experimental: {
 *   compaction: defaultCompaction({ threshold: 0.8 }),
 * },
 * ```
 */
export function defaultCompaction(
  options: DefaultCompactionOptions = {},
): (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined> {
  const fraction = options.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  const text = textCompaction(options);
  const nativeRun = nativeCompaction(
    options.threshold === undefined ? {} : { threshold: options.threshold },
  );
  const summarizesAsText = options.model !== undefined || options.instructions !== undefined;

  return async (ctx) => {
    const native = nativeCompactionOf(ctx);
    if (summarizesAsText || native === undefined) return await text(ctx);
    if (native.isEnabled !== undefined) {
      if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, fraction))) {
        return undefined;
      }
      if (!(await native.isEnabled())) return await text(ctx);
    }
    let kept: readonly StoredHistoryMessage[] | undefined;
    try {
      kept = await nativeRun(ctx);
    } catch (error) {
      if (ctx.abortSignal.aborted) throw error;
      log.warn("The model's own compaction failed, so eve summarizes the history as text", {
        sessionId: ctx.session.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return await native.keepRecord(text)(ctx);
    }
    if (kept === undefined && (ctx.overflow || ctx.requested)) {
      return await native.keepRecord(text)(ctx);
    }
    return kept;
  };
}
