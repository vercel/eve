import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import { resolveWorkflowVmForStart } from "#hosts/workflow/runtime/vm-mode.js";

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
  const addSpeculative =
    raw?.allowSpeculativeDecisions === undefined && env !== "0" && env !== "false";
  const currentDeploymentId =
    process.env.VERCEL_DEPLOYMENT_ID?.trim() || process.env.WORKFLOW_DEPLOYMENT_ID?.trim();
  const targetsOtherDeployment =
    typeof raw?.deploymentId === "string" &&
    raw.deploymentId.length > 0 &&
    currentDeploymentId !== undefined &&
    currentDeploymentId.length > 0 &&
    raw.deploymentId !== currentDeploymentId;
  const runtime =
    raw?.runtime !== undefined
      ? undefined
      : targetsOtherDeployment
        ? "node"
        : resolveWorkflowVmForStart(raw?.runtime);
  let opts = raw;
  if (addSpeculative || runtime !== undefined) {
    const next: Record<string, unknown> = { ...raw };
    if (addSpeculative) next.allowSpeculativeDecisions = true;
    if (runtime !== undefined) next.runtime = runtime;
    opts = next;
  }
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

export async function readQuickJSFlowAssets(): Promise<Record<string, Uint8Array>> {
  const { readQuickJSAssets } = await import("#compiled/@workflow/core/runtime/quickjs-assets.js");
  return await readQuickJSAssets();
}

export async function createQuickJSFlowBaseline(workflowCode: string) {
  const { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET } =
    await import("#compiled/@workflow/core/runtime/quickjs-baseline.js");
  const built = await createPrebuiltQuickJSBaseline(workflowCode);
  return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
}
