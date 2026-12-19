import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import { resolveWorkflowVmForStart } from "#hosts/workflow/runtime/vm-mode.js";
import { parseWorkflowVmEnv } from "#shared/workflow-vm.js";

export * from "#compiled/@workflow/core/runtime.js";
export type {
  StartOptionsWithoutDeploymentId,
  WorkflowFunction,
  WorkflowMetadata,
} from "#compiled/@workflow/core/runtime/start.js";

async function resolveCurrentDeploymentIdForStart(rawWorld: unknown): Promise<string | undefined> {
  const vercelDeploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (
    vercelDeploymentId !== undefined &&
    vercelDeploymentId.length > 0 &&
    vercelDeploymentId !== "latest"
  ) {
    return vercelDeploymentId;
  }
  try {
    const world = (rawWorld !== undefined ? rawWorld : await workflowRuntime.getWorld()) as
      | { readonly getDeploymentId?: () => Promise<string> | string }
      | undefined;
    const id = (await world?.getDeploymentId?.())?.trim();
    return id !== undefined && id.length > 0 && id !== "latest" ? id : undefined;
  } catch {
    return undefined;
  }
}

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
  const envVm = raw?.runtime === undefined ? parseWorkflowVmEnv() : undefined;
  const configuredVm = resolveWorkflowVmForStart(raw?.runtime);
  let runtime = configuredVm;
  if (
    raw?.runtime === undefined &&
    typeof raw?.deploymentId === "string" &&
    raw.deploymentId.length > 0 &&
    (configuredVm === "quickjs" || envVm === "quickjs")
  ) {
    const currentDeploymentId = await resolveCurrentDeploymentIdForStart(raw.world);
    if (
      raw.deploymentId === "latest" ||
      currentDeploymentId === undefined ||
      raw.deploymentId !== currentDeploymentId
    ) {
      runtime = "node";
    }
  }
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
