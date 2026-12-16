import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";

export * from "#compiled/@workflow/core/runtime.js";
export type {
  StartOptionsWithoutDeploymentId,
  WorkflowFunction,
  WorkflowMetadata,
} from "#compiled/@workflow/core/runtime/start.js";

export const start: typeof workflowRuntime.start = (async (
  workflow: (...args: unknown[]) => Promise<unknown>,
  argsOrOptions?: unknown,
  options?: unknown,
) => {
  const args = Array.isArray(argsOrOptions) ? argsOrOptions : undefined;
  const shim = activeInProcessWorkflowShim();
  if (shim !== undefined) return await shim.start(workflow, args);
  const raw = (
    args === undefined && typeof argsOrOptions === "object" && argsOrOptions !== null
      ? argsOrOptions
      : options
  ) as Record<string, unknown> | undefined;
  const env = process.env.WORKFLOW_ALLOW_SPECULATIVE_DECISIONS;
  const opts =
    raw?.allowSpeculativeDecisions !== undefined || env === "0" || env === "false"
      ? raw
      : { ...raw, allowSpeculativeDecisions: true };
  return await (workflowRuntime.start as (...args: unknown[]) => Promise<unknown>)(
    workflow,
    args ?? [],
    opts,
  );
}) as typeof workflowRuntime.start;

export function setWorld(world: unknown): void {
  workflowRuntime.setWorld(world as Parameters<typeof workflowRuntime.setWorld>[0]);
}

export { resolveRunEncryptionKey } from "#compiled/@workflow/core/runtime/helpers.js";
