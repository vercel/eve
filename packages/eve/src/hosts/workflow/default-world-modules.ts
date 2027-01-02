import { WORKFLOW_NAME } from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";

export type OpenEventsChannelFn = (runId: string) => (() => void) | undefined;

export async function loadDefaultVercelWorld(): Promise<WorldPort> {
  const mod = await import("@workflow/world-vercel");
  return mod.createWorld() as WorldPort;
}

export async function loadDefaultVercelWorldWithChannel(): Promise<{
  readonly openEventsChannel?: OpenEventsChannelFn;
  readonly world: WorldPort;
}> {
  const mod = await import("@workflow/world-vercel");
  const rawOpen = Reflect.get(mod, "openEventsChannel");
  const openEventsChannel: OpenEventsChannelFn | undefined =
    typeof rawOpen === "function"
      ? (runId: string) =>
          (
            rawOpen as (
              runId: string,
              config?: unknown,
              options?: { readonly workflowName?: string },
            ) => (() => void) | undefined
          )(runId, undefined, { workflowName: WORKFLOW_NAME })
      : undefined;
  return {
    ...(openEventsChannel !== undefined && { openEventsChannel }),
    world: mod.createWorld() as WorldPort,
  };
}

export async function loadDefaultLocalWorld(dataDir: string): Promise<WorldPort> {
  const mod = await import("@workflow/world-local");
  return mod.createWorld({ dataDir, recoverActiveRuns: false }) as WorldPort;
}
