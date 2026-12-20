import { coreHost } from "#context/core-host.js";
import { textCompaction } from "#execution/compaction/strategies/text.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import { defaultCompactionThresholdOf } from "#shared/compaction-strategy.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export const defaultCompactionHarness: Harness = /*#__PURE__*/ defineHarness({
  call: async (ctx, below) => {
    if (ctx.purpose === "turn" && !ctx.hasEmittedOutput && ctx.request.messages.length > 0) {
      await ctx.compact();
    }
    return await below();
  },
  compact: (ctx, below) => {
    const threshold = defaultCompactionThresholdOf(ctx);
    const options = threshold === undefined ? undefined : { threshold };
    const strategy =
      coreHost().provider?.nativeCompaction?.defaultStrategy?.(options) ?? textCompaction(options);
    return adaptCompactionStrategy(strategy)(ctx, below);
  },
});
