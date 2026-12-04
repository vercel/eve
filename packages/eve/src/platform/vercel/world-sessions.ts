import { worldSessions } from "#execution/actors/world-sessions.js";
import { getWorld } from "#internal/workflow/runtime.js";
import type { Sessions } from "#platform/entities.js";

const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

function keepAlive(task: Promise<unknown>): void {
  const context = (
    globalThis as {
      [REQUEST_CONTEXT]?: {
        readonly get?: () => { readonly waitUntil?: (task: Promise<unknown>) => void } | undefined;
      };
    }
  )[REQUEST_CONTEXT]?.get?.();
  context?.waitUntil?.(task);
}

export function vercelWorldSessions(): Sessions {
  return worldSessions(async () => await getWorld(), {
    deploymentId: process.env.VERCEL_DEPLOYMENT_ID ?? "eve-world-sessions",
    keepAlive,
  });
}
