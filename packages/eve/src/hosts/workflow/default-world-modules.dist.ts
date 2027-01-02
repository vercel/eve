import { WORKFLOW_NAME } from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { requireEveInternal } from "#shared/node-runtime.js";

export type OpenEventsChannelFn = (runId: string) => (() => void) | undefined;

interface WorldFactoryModule {
  readonly createWorld: (options?: {
    readonly dataDir?: string;
    readonly recoverActiveRuns?: boolean;
  }) => unknown;
}

interface VercelWorldModule {
  readonly createWorld: () => unknown;
  readonly openEventsChannel?: (
    runId: string,
    config?: unknown,
    options?: { readonly workflowName?: string },
  ) => (() => void) | undefined;
}

export async function loadDefaultVercelWorld(): Promise<WorldPort> {
  const mod = (await import("@workflow/world-vercel")) as unknown as VercelWorldModule;
  return mod.createWorld() as WorldPort;
}

export async function loadDefaultVercelWorldWithChannel(): Promise<{
  readonly openEventsChannel?: OpenEventsChannelFn;
  readonly world: WorldPort;
}> {
  const mod = (await import("@workflow/world-vercel")) as unknown as VercelWorldModule;
  const openEventsChannel =
    typeof mod.openEventsChannel === "function"
      ? (runId: string) => mod.openEventsChannel!(runId, undefined, { workflowName: WORKFLOW_NAME })
      : undefined;
  return {
    ...(openEventsChannel !== undefined && { openEventsChannel }),
    world: mod.createWorld() as WorldPort,
  };
}

export async function loadDefaultLocalWorld(dataDir: string): Promise<WorldPort> {
  const mod = requireEveInternal<WorldFactoryModule>(
    ["hosts", "workflow", "world-local.js"].join("/"),
    import.meta.url,
    "vercel()",
  );
  return mod.createWorld({ dataDir, recoverActiveRuns: false }) as WorldPort;
}
