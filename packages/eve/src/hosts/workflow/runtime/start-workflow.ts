import { context, trace } from "@opentelemetry/api";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import {
  getWorld,
  start,
  type Run,
  type StartOptionsWithoutDeploymentId,
  type WorkflowFunction,
  type WorkflowMetadata,
} from "#hosts/workflow/runtime/runtime.js";
import { pinRunId } from "#hosts/workflow/runtime/start-claim.js";
import { isAgentTraceContext } from "#instrumentation/tracing/eve/agent-trace-context.js";

function resolveInstalledEveVersion(): string | undefined {
  const ua = createEveCoreHost().telemetry?.packageUserAgent?.();
  if (ua === undefined) return undefined;
  const slash = ua.lastIndexOf("/");
  return slash >= 0 && slash + 1 < ua.length ? ua.slice(slash + 1) : undefined;
}

export type WorkflowStartClaim = (runId: string) => {
  readonly token: string;
  readonly metadata?: unknown;
};

export async function startWorkflowOnCurrentDeployment<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  options?: StartOptionsWithoutDeploymentId,
): Promise<Run<unknown> | Run<TResult>> {
  return await startWorkflowOnDeployment(
    workflow,
    args,
    await resolveCurrentWorkflowDeploymentId(),
    options,
  );
}

export async function startWorkflowOnDeployment<TArgs extends unknown[], TResult>(
  workflow: WorkflowFunction<TArgs, TResult> | WorkflowMetadata,
  args: TArgs,
  deploymentId: string,
  options?: StartOptionsWithoutDeploymentId,
  claim?: WorkflowStartClaim,
): Promise<Run<unknown> | Run<TResult>> {
  return await withWorkflowStartContext(async () => {
    if (deploymentId.length === 0 || deploymentId === "latest") {
      throw new Error("Workflow starts require an exact deployment id.");
    }
    const eveVersion = resolveInstalledEveVersion();
    const startOptions = {
      ...options,
      allowReservedAttributes: true,
      attributes: {
        ...options?.attributes,
        ...(eveVersion !== undefined && { [EVE_VERSION_ATTRIBUTE]: eveVersion }),
      },
      deploymentId,
    };
    if (claim === undefined) return await start(workflow, args, startOptions);
    const pinned = pinRunId(await getWorld(), startOptions);
    const run = await start(workflow, args, {
      ...startOptions,
      hook: claim(pinned.runId),
      world: pinned.world,
    });
    if (run.runId !== pinned.runId) {
      await run.cancel().catch(() => {});
      throw new Error(
        `Workflow started run "${run.runId}" instead of the pinned "${pinned.runId}", so its claimed hook names the wrong run.`,
      );
    }
    return run;
  });
}

export async function resolveCurrentWorkflowDeploymentId(): Promise<string> {
  const deploymentId =
    process.env.VERCEL_DEPLOYMENT_ID?.trim() || (await (await getWorld()).getDeploymentId()).trim();
  if (deploymentId.length === 0 || deploymentId === "latest") {
    throw new Error("Workflow runtime could not resolve an exact deployment id.");
  }
  return deploymentId;
}

async function withWorkflowStartContext<TResult>(callback: () => Promise<TResult>) {
  const activeContext = context.active();
  const workflowContext = isAgentTraceContext(activeContext)
    ? trace.deleteSpan(activeContext)
    : activeContext;
  return await context.with(workflowContext, callback);
}
