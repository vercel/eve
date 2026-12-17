import { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
import { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
import { defaultPromptCacheHarness } from "#execution/core/cache-aware-waits.js";
import { defaultStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export {
  cacheAwareWaitsHarness,
  defaultPromptCacheHarness,
  promptCacheHarness,
} from "#execution/core/cache-aware-waits.js";
export { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
export { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
export { defaultStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
export { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";

export const defaultCoreHarness: Harness = /*#__PURE__*/ defineHarness({
  use: [
    defaultRecoveryHarness,
    defaultStructuredOutputHarness,
    defaultContinuationHarness,
    defaultCompactionHarness,
    defaultPromptCacheHarness,
  ],
});

export const defaultEveHarness: Harness = defaultCoreHarness;
