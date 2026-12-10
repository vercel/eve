import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import { workflowToolContinuationDriver } from "#hosts/workflow/tools/continuation-driver.js";

export function defaultContinuationDrivers(): readonly ContinuationDriver[] {
  return [codeModeContinuationDriver, workflowToolContinuationDriver];
}
