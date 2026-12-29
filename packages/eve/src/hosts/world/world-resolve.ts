import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { ensureWorkflowWorldInstalled } from "#hosts/workflow-world-lifecycle.js";
import type { WorldPort } from "./world-port.js";

export type OpenEventsChannel = (runId: string) => (() => void) | undefined;

export function isVercelWorld(world: WorldPort): boolean {
  const candidate = world as Partial<{
    readonly regionForRunId: unknown;
    readonly resolveLatestDeploymentId: unknown;
  }>;
  return (
    typeof candidate.regionForRunId === "function" &&
    typeof candidate.resolveLatestDeploymentId === "function"
  );
}

export async function resolveOpenEventsChannel(
  world: WorldPort,
  explicit?: OpenEventsChannel,
): Promise<OpenEventsChannel | undefined> {
  if (explicit !== undefined) return explicit;
  const attached = (world as { readonly openEventsChannel?: unknown }).openEventsChannel;
  if (typeof attached === "function") {
    const opener = attached as OpenEventsChannel;
    return (runId: string) => opener(runId);
  }
  return undefined;
}

export async function resolveInstalledOrDefaultWorld(
  explicit?: WorldPort,
): Promise<{ readonly release?: () => Promise<void>; readonly world: WorldPort }> {
  if (explicit !== undefined) return { world: explicit };
  await ensureWorkflowWorldInstalled().catch(() => undefined);
  try {
    const installed = (await workflowRuns.getInstalledWorld()) as WorldPort | undefined;
    if (installed !== undefined && installed !== null) {
      return { world: installed };
    }
  } catch {
    const acquired = await workflowRuns.acquireDefaultWorld();
    return { release: acquired.release, world: acquired.world };
  }
  const acquired = await workflowRuns.acquireDefaultWorld();
  return { release: acquired.release, world: acquired.world };
}
