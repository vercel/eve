import { createLogger } from "#context/logging.js";
import { DEFAULT_COMPACTION_THRESHOLD } from "#shared/compaction.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";

import { assertThreshold, belowThreshold, thresholdTokens } from "./budget.js";
import { textCompactionStrategy, type TextCompactionOptions } from "./text.js";

const log = /*#__PURE__*/ createLogger("harness.compaction");

/** Options for {@link createCompactionHarness}. */
export type CompactionHarnessOptions = Omit<TextCompactionOptions, "placement">;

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
  maxThresholdTokens?: number,
): Promise<T | undefined> {
  if (isEnabled !== undefined) {
    if (
      belowThreshold(
        ctx,
        thresholdTokens(ctx.model.contextWindowTokens, threshold, maxThresholdTokens),
      )
    ) {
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
  const cappedByTokenLimit =
    maxThresholdTokens !== undefined &&
    !belowThreshold(
      ctx,
      thresholdTokens(ctx.model.contextWindowTokens, threshold, maxThresholdTokens),
    );
  return kept === undefined && (ctx.overflow || ctx.requested || cappedByTokenLimit)
    ? await fallback()
    : kept;
}

export function defaultCompactionStrategy(
  options: CompactionHarnessOptions = {},
): HarnessCompactionStrategy {
  if (options.threshold !== undefined) assertThreshold(options.threshold);
  const text = textCompactionStrategy(options);
  const summarizesAsText = options.model !== undefined || options.instructions !== undefined;

  return async (ctx, below) => {
    const threshold = options.threshold ?? ctx.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
    assertThreshold(threshold);
    const { native } = ctx;
    if (summarizesAsText || native === undefined) return await text(ctx, below);
    return await nativeThenText(
      ctx,
      threshold,
      () => native.compact({ threshold }),
      () => text(ctx, below),
      () =>
        native.preserveNativeRecords((sub) =>
          sub.requested || sub.overflow || sub.fixedTokens <= ctx.fixedTokens
            ? text(sub, below)
            : text({ ...sub, tokens: ctx.tokens }, below),
        ),
      () => native.isEnabled(),
      options.thresholdTokens,
    );
  };
}

/** Default compaction harness included in {@link defaultCoreHarness}. */
export const defaultCompactionHarness: Harness = /*#__PURE__*/ defineHarness({
  call: async (ctx, below) => {
    if (ctx.purpose === "turn" && !ctx.hasEmittedOutput && ctx.request.messages.length > 0) {
      await ctx.compact();
    }
    return await below();
  },
  compact: /*#__PURE__*/ defaultCompactionStrategy(),
});

/** Creates eve's default compaction harness (native compaction with text-summary fallback). */
export function createCompactionHarness(options: CompactionHarnessOptions = {}): Harness {
  return defineHarness({ compact: defaultCompactionStrategy(options) });
}
