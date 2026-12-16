import { experimentalCacheAwareWaitsHarness } from "#execution/core/cache-aware-waits.js";
import { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
import { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
import { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export {
  cacheAwareWaitsHarness,
  experimentalCacheAwareWaitsHarness,
} from "#execution/core/cache-aware-waits.js";
export { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
export { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
export { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";

export const defaultEveHarness: Harness = /*#__PURE__*/ defineHarness({
  use: [
    defaultRecoveryHarness,
    defaultContinuationHarness,
    defaultCompactionHarness,
    experimentalCacheAwareWaitsHarness,
  ],
});
