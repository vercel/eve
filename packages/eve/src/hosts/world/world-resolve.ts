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

async function loadVercelEventsChannel(): Promise<OpenEventsChannel | undefined> {
  const candidates = [
    new URL("../../../vendor/workflow-world-vercel.js", import.meta.url).href,
    ["@workflow", "world-vercel"].join("/"),
  ];
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as { readonly openEventsChannel?: unknown };
      if (typeof mod.openEventsChannel === "function") {
        const opener = mod.openEventsChannel as (
          runId: string,
          config?: undefined,
          options?: { readonly workflowName?: string },
        ) => (() => void) | undefined;
        return (runId: string) => opener(runId, undefined, { workflowName: "eve/session" });
      }
    } catch {
      continue;
    }
  }
  return undefined;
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
  if (!isVercelWorld(world)) return undefined;
  return await loadVercelEventsChannel();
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
