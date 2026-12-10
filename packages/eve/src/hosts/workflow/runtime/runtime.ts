import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import {
  ensureLazyWorkflowWorldInstalled,
  isLazyWorkflowWorldInstalled,
} from "#hosts/workflow/runtime/lazy-world.js";

export * from "#compiled/@workflow/core/runtime.js";
export type {
  StartOptionsWithoutDeploymentId,
  WorkflowFunction,
  WorkflowMetadata,
} from "#compiled/@workflow/core/runtime/start.js";

export const start: typeof workflowRuntime.start = (async (
  workflow: (...args: unknown[]) => Promise<unknown>,
  args?: unknown[],
  options?: unknown,
) => {
  const shim = activeInProcessWorkflowShim();
  if (shim !== undefined) {
    return await shim.start(workflow, args);
  }
  if (!isLazyWorkflowWorldInstalled()) {
    await ensureLazyWorkflowWorldInstalled();
  }
  return await (
    workflowRuntime.start as (
      workflow: (...args: unknown[]) => Promise<unknown>,
      args?: unknown[],
      options?: unknown,
    ) => Promise<unknown>
  )(workflow, args, options);
}) as typeof workflowRuntime.start;

export function setWorld(world: unknown): void {
  workflowRuntime.setWorld(world as Parameters<typeof workflowRuntime.setWorld>[0]);
}

export { resolveRunEncryptionKey } from "#compiled/@workflow/core/runtime/helpers.js";
