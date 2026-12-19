import * as workflowRuntime from "#compiled/@workflow/core/runtime.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import { configuredWorkflowVm } from "#hosts/workflow/runtime/vm-mode.js";
import type { AgentWorkflowVmDefinition } from "#shared/agent-definition.js";
import { parseWorkflowVmEnv } from "#shared/workflow-vm.js";

export * from "#compiled/@workflow/core/runtime.js";
export type {
  StartOptionsWithoutDeploymentId,
  WorkflowFunction,
  WorkflowMetadata,
} from "#compiled/@workflow/core/runtime/start.js";

async function resolveCurrentDeploymentIdForStart(rawWorld: unknown): Promise<string | undefined> {
  try {
    const world = (rawWorld !== undefined ? rawWorld : await workflowRuntime.getWorld()) as
      | { readonly getDeploymentId?: () => Promise<string> | string }
      | undefined;
    const id = (await world?.getDeploymentId?.())?.trim();
    if (id !== undefined && id.length > 0 && id !== "latest") {
      return id;
    }
  } catch {}
  if (rawWorld !== undefined) {
    return undefined;
  }
  const vercelDeploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  return vercelDeploymentId !== undefined &&
    vercelDeploymentId.length > 0 &&
    vercelDeploymentId !== "latest"
    ? vercelDeploymentId
    : undefined;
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
  let runtime: AgentWorkflowVmDefinition | undefined;
  if (raw?.runtime === undefined) {
    const envVm = parseWorkflowVmEnv();
    const configuredVm = envVm === undefined ? configuredWorkflowVm() : undefined;
    runtime = configuredVm;
    if (
      typeof raw?.deploymentId === "string" &&
      raw.deploymentId.length > 0 &&
      (configuredVm === "quickjs" || envVm === "quickjs")
    ) {
      if (raw.deploymentId === "latest") {
        runtime = "node";
      } else {
        const currentDeploymentId = await resolveCurrentDeploymentIdForStart(raw.world);
        if (currentDeploymentId === undefined || raw.deploymentId !== currentDeploymentId) {
          runtime = "node";
        }
      }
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
