import { createWorld } from "@workflow/world-local";
import { cachedLocalWorld, createWorldRuntime } from "eve/experimental/world";

import { agent } from "./agent.ts";

const dataDir = process.env.EVE_WORLD_DATA_DIR ?? ".eve/world";

// One World per data directory per process, so dev-server reloads reuse its SQLite handles.
export const world = cachedLocalWorld(dataDir, () => createWorld({ dataDir }));

export const runtime = createWorldRuntime({
  agent,
  world,
  // Encrypts fail-closed when the World hands out per-run keys (such as @workflow/world-vercel);
  // the local World has none, so it writes plaintext under .eve/world.
  encryption: "auto",
  // Turns hand over to a queue wake before the function's maximum duration.
  maxDurationMs: 60_000,
  // In Next.js pass `after` from "next/server"; on Vercel Functions, `waitUntil`.
  waitUntil: (promise) => void promise,
});
