import type { HarnessRunContext } from "../../core/harness.ts";

/** Every module runner.mjs loads, relative to this directory. Bundles copy and hash exactly these. */
export const runnerFiles = ["runner.mjs", "v27-wire.mjs"] as const;

/** Tells runner.mjs the agent step's timeout so it can fail an unsettled stream before the kill. */
export function agentTimeoutVariable(ctx: HarnessRunContext): Record<string, string> {
  return ctx.agentTimeoutMs ? { EVE_AGENT_TIMEOUT_MS: String(ctx.agentTimeoutMs) } : {};
}
