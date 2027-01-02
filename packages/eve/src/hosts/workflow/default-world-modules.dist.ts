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
  const mod = requireEveInternal<WorldFactoryModule>(
    ["hosts", "workflow", "world-local.js"].join("/"),
    import.meta.url,
    "vercel()",
  );
  return mod.createWorld({ dataDir, recoverActiveRuns: false }) as WorldPort;
}
