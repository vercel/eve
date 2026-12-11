import type { WorldPort } from "#hosts/world/world-port.js";

export async function loadDefaultVercelWorld(): Promise<WorldPort> {
  const mod = await import("#compiled/@workflow/world-vercel/index.js");
  return mod.createWorld() as WorldPort;
}

export async function loadDefaultLocalWorld(dataDir: string): Promise<WorldPort> {
  const mod = await import("#compiled/@workflow/world-local/index.js");
  return mod.createWorld({ dataDir }) as WorldPort;
}
