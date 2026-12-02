import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";

interface InProcessWorkflowRuntimeShim {
  readonly hasHost: () => boolean;
  readonly resumeHook: (token: string, payload: unknown) => Promise<boolean>;
  readonly start: (
    workflow: (...args: unknown[]) => Promise<unknown>,
    args?: unknown[],
  ) => Promise<unknown>;
}

function inProcessRuntimeShim(): InProcessWorkflowRuntimeShim | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("eve.in-process-workflow-shim")
  ] as InProcessWorkflowRuntimeShim | undefined;
}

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
  const shim = inProcessRuntimeShim();
  if (shim?.hasHost() === true) {
    return await shim.start(workflow, args);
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
