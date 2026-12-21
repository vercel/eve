import type { WorldPort } from "#hosts/world/world-port.js";
import { requireEveInternal } from "#shared/node-runtime.js";

interface WorldFactoryModule {
  readonly createWorld: (options?: { readonly dataDir?: string }) => unknown;
}

export async function loadDefaultVercelWorld(): Promise<WorldPort> {
  const mod = await import("@workflow/world-vercel");
  return mod.createWorld() as WorldPort;
}

export async function loadDefaultLocalWorld(dataDir: string): Promise<WorldPort> {
  const mod = requireEveInternal<WorldFactoryModule>(
    ["hosts", "workflow", "world-local.js"].join("/"),
    import.meta.url,
    "vercel()",
  );
  return mod.createWorld({ dataDir }) as WorldPort;
}
