import { createLogger } from "#context/logging.js";
import { belowThreshold, thresholdTokens } from "#execution/compaction/strategies/budget.js";
import { textCompaction } from "#execution/compaction/strategies/text.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import {
  DEFAULT_COMPACTION_THRESHOLD,
  defaultCompactionThresholdOf,
} from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

const log = /*#__PURE__*/ createLogger("harness.compaction");

export const defaultCompactionHarness: Harness = /*#__PURE__*/ defineHarness({
  call: async (ctx, below) => {
    if (ctx.purpose === "turn" && !ctx.hasEmittedOutput && ctx.request.messages.length > 0) {
      await ctx.compact();
    }
    return await below();
  },
  compact: async (ctx, below) => {
    const threshold = defaultCompactionThresholdOf(ctx);
    const runText = adaptCompactionStrategy(
      textCompaction(threshold === undefined ? undefined : { threshold }),
    );
    const { native } = ctx;
    if (native === undefined) return await runText(ctx, below);
    if (
      belowThreshold(
        ctx,
        thresholdTokens(ctx.model.contextWindowTokens, threshold ?? DEFAULT_COMPACTION_THRESHOLD),
      )
    ) {
      return undefined;
    }
    if (!(await native.isEnabled())) return await runText(ctx, below);
    const fallback = () => native.preserveNativeRecords((sub) => runText(sub, below));
    let kept: readonly EveModelMessage[] | undefined;
    try {
      kept = await native.compact(threshold === undefined ? undefined : { threshold });
    } catch (error) {
      if (ctx.abortSignal.aborted) throw error;
      log.warn("The model's own compaction failed, so eve summarizes the history as text", {
        error: error instanceof Error ? error.message : String(error),
        sessionId: ctx.session.id,
      });
      return await fallback();
    }
    return kept === undefined && (ctx.overflow || ctx.requested) ? await fallback() : kept;
  },
});
