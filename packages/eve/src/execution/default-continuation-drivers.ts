import type { ContinuationDriver } from "#execution/continuation-driver.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";

export function defaultContinuationDrivers(): readonly ContinuationDriver[] {
  return [codeModeContinuationDriver, workflowToolContinuationDriver];
}
