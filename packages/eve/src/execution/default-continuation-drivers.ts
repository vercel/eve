import { legacyCodeModeContinuationDriver } from "#backcompat/legacy-code-mode/driver.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";

export function defaultContinuationDrivers(now?: () => number): readonly ContinuationDriver[] {
  return [
    createResumableToolDriver(now ? { now } : undefined),
    workflowToolContinuationDriver,
    legacyCodeModeContinuationDriver,
  ];
}
