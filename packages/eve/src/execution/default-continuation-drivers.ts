import { legacyCodeModeContinuationDriver } from "#backcompat/legacy-code-mode/driver.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { workflowToolContinuationDriver } from "#hosts/workflow/tools/continuation-driver.js";

export function defaultContinuationDrivers(): readonly ContinuationDriver[] {
  return [workflowToolContinuationDriver, legacyCodeModeContinuationDriver];
}
