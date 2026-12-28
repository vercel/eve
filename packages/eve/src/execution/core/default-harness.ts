import { defaultCodeUpgradeHarness } from "#execution/core/code-upgrade-harness.js";
import { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
import { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
import { defaultPromptCacheHarness } from "#execution/core/cache-aware-waits.js";
import { defaultSteeringHarness } from "#execution/core/steering-harness.js";
import { defaultStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { defaultToolOutputBudgetHarness } from "#execution/core/tool-output-budget-harness.js";
import { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export {
  createPromptCacheHarness,
  defaultPromptCacheHarness,
  type PromptCacheHarnessOptions,
} from "#execution/core/cache-aware-waits.js";
export {
  createMaxStepsHarness,
  defaultMaxStepsHarness,
  type MaxStepsHarnessOptions,
} from "#execution/core/max-steps-harness.js";
export {
  createToolOutputBudgetHarness,
  defaultToolOutputBudgetHarness,
  type ToolOutputBudgetHarnessOptions,
} from "#execution/core/tool-output-budget-harness.js";
export {
  createCodeUpgradeHarness,
  defaultCodeUpgradeHarness,
  type CodeUpgradeHarnessOptions,
} from "#execution/core/code-upgrade-harness.js";
export { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
export { defaultContinuationHarness } from "#execution/core/continuation-harness.js";
export { defaultSteeringHarness } from "#execution/core/steering-harness.js";
export { defaultStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
export { defaultRecoveryHarness } from "#execution/model-port/default-policies.js";

/** Default core operational harness stack combining recovery, structured output, continuation, compaction, prompt caching, steering, and tool-output budgeting. */
export const defaultCoreHarness: Harness = /*#__PURE__*/ defineHarness({
  use: [
    defaultRecoveryHarness,
    defaultStructuredOutputHarness,
    defaultContinuationHarness,
    defaultCompactionHarness,
    defaultCodeUpgradeHarness,
    defaultPromptCacheHarness,
    defaultSteeringHarness,
    defaultToolOutputBudgetHarness,
  ],
});
