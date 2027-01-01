import type { WorldPort } from "#hosts/world/world-port.js";

export async function loadDefaultVercelWorld(): Promise<WorldPort> {
  const mod = await import("@workflow/world-vercel");
  return mod.createWorld() as WorldPort;
}

export async function loadDefaultLocalWorld(dataDir: string): Promise<WorldPort> {
  const mod = await import("@workflow/world-local");
  return mod.createWorld({ dataDir }) as WorldPort;
}
