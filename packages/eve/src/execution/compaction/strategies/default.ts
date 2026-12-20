import { nativeThenText } from "#execution/core/compaction-harness.js";
import { DEFAULT_COMPACTION_THRESHOLD } from "#shared/compaction.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";

import { assertThreshold } from "./budget.js";
import { textCompactionStrategy, type TextCompactionOptions } from "./text.js";

/** Options for {@link createCompactionHarness}. */
export type CompactionHarnessOptions = Omit<TextCompactionOptions, "placement">;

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
      () => native.preserveNativeRecords((sub) => text(sub, below)),
      () => native.isEnabled(),
    );
  };
}

/** Creates eve's default compaction harness (native compaction with text-summary fallback). */
export function createCompactionHarness(options: CompactionHarnessOptions = {}): Harness {
  return defineHarness({ compact: defaultCompactionStrategy(options) });
}
