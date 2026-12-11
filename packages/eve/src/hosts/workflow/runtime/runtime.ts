import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";

export * from "#compiled/@workflow/core/runtime.js";
export type {
  StartOptionsWithoutDeploymentId,
  WorkflowFunction,
  WorkflowMetadata,
} from "#compiled/@workflow/core/runtime/start.js";

function withDefaultSpeculativeDecisions(options: unknown): unknown {
  if (
    (options as { readonly allowSpeculativeDecisions?: unknown } | undefined)
      ?.allowSpeculativeDecisions !== undefined
  ) {
    return options;
  }
  const env = process.env.WORKFLOW_ALLOW_SPECULATIVE_DECISIONS;
  if (env === "0" || env === "false") {
    return options;
  }
  return options === undefined
    ? { allowSpeculativeDecisions: true }
    : { ...(options as Record<string, unknown>), allowSpeculativeDecisions: true };
}

export const start: typeof workflowRuntime.start = (async (
  workflow: (...args: unknown[]) => Promise<unknown>,
  argsOrOptions?: unknown,
  options?: unknown,
) => {
  const shim = activeInProcessWorkflowShim();
  if (shim !== undefined) {
    return await shim.start(workflow, Array.isArray(argsOrOptions) ? argsOrOptions : undefined);
  }
  const runtimeStart = workflowRuntime.start as (...args: unknown[]) => Promise<unknown>;
  if (Array.isArray(argsOrOptions)) {
    return await runtimeStart(workflow, argsOrOptions, withDefaultSpeculativeDecisions(options));
  }
  if (typeof argsOrOptions === "object" && argsOrOptions !== null) {
    return await runtimeStart(workflow, withDefaultSpeculativeDecisions(argsOrOptions));
  }
  const resolved = withDefaultSpeculativeDecisions(options);
  return resolved === undefined
    ? await runtimeStart(workflow)
    : await runtimeStart(workflow, [], resolved);
}) as typeof workflowRuntime.start;

export function setWorld(world: unknown): void {
  workflowRuntime.setWorld(world as Parameters<typeof workflowRuntime.setWorld>[0]);
}

export { resolveRunEncryptionKey } from "#compiled/@workflow/core/runtime/helpers.js";
