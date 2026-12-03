import type { World } from "#compiled/@workflow/world/index.js";

export function assertStartClaims(world: World): void {
  if (world.capabilities?.atomicStartHook?.active === true) return;
  throw new Error(
    "The configured Workflow world does not support atomic start hooks, which eve needs to start a session. Use the local world, Vercel Workflow, or @workflow/world-postgres 5.1.1 or later.",
  );
}
