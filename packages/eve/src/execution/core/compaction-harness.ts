import { createLogger } from "#context/logging.js";
import { belowThreshold, thresholdTokens } from "#execution/compaction/strategies/budget.js";
import { textCompaction } from "#execution/compaction/strategies/text.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import {
  DEFAULT_COMPACTION_THRESHOLD,
  defaultCompactionThresholdOf,
} from "#shared/compaction-strategy.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

const log = /*#__PURE__*/ createLogger("harness.compaction");

export async function nativeThenText<T>(
  ctx: {
    readonly abortSignal: AbortSignal;
    readonly model: { readonly contextWindowTokens?: number };
    readonly overflow: boolean;
    readonly requested: boolean;
    readonly session: { readonly id: string };
    readonly tokens: number;
  },
  threshold: number,
  runNative: () => Promise<T | undefined>,
  runText: () => Promise<T | undefined> | T | undefined,
  fallback: () => Promise<T | undefined> | T | undefined,
  isEnabled?: () => Promise<boolean>,
): Promise<T | undefined> {
  if (isEnabled !== undefined) {
    if (belowThreshold(ctx, thresholdTokens(ctx.model.contextWindowTokens, threshold))) {
      return undefined;
    }
    if (!(await isEnabled())) return await runText();
  }
  let kept: T | undefined;
  try {
    kept = await runNative();
  } catch (error) {
    if (ctx.abortSignal.aborted) throw error;
    log.warn("The model's own compaction failed, so eve summarizes the history as text", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: ctx.session.id,
    });
    return await fallback();
  }
  return kept === undefined && (ctx.overflow || ctx.requested) ? await fallback() : kept;
}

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
    return await nativeThenText(
      ctx,
      threshold ?? DEFAULT_COMPACTION_THRESHOLD,
      () => native.compact(threshold === undefined ? undefined : { threshold }),
      () => runText(ctx, below),
      () => native.preserveNativeRecords((sub) => runText(sub, below)),
      () => native.isEnabled(),
    );
  },
});
