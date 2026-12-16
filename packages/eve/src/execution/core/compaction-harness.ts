import { defaultCompaction } from "#execution/compaction/strategies/default.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultCompactionThresholdOf } from "#shared/compaction-strategy.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export const defaultCompactionHarness: Harness = /*#__PURE__*/ defineHarness({
  compact: (ctx, below) => {
    const threshold = defaultCompactionThresholdOf(ctx);
    return adaptCompactionStrategy(
      defaultCompaction(threshold === undefined ? undefined : { threshold }),
    )(ctx, below);
  },
});
