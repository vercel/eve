import { sleep as workflowSleep } from "#compiled/@workflow/core/index.js";

import type { WorkflowToolContext } from "#public/tools/index.js";
import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";

function sleepFor(ms: number): Promise<void> {
  const shim = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("eve.in-process-workflow-shim")
  ] as
    | { readonly hasHost: () => boolean; readonly sleep: (ms: number) => Promise<void> }
    | undefined;
  return shim?.hasHost() ? shim.sleep(ms) : workflowSleep(ms);
}

/** Waits durably, and stops early when a new message arrives. */
export async function executeSleepTool(
  input: SleepToolInput,
  ctx: WorkflowToolContext,
): Promise<SleepToolOutput> {
  "use workflow";

  if (ctx.abortSignal.aborted) return { interrupted: true };

  const interrupted = new Promise<"interrupted">((resolve) =>
    ctx.abortSignal.addEventListener("abort", () => resolve("interrupted"), { once: true }),
  );
  const elapsed = sleepFor(Math.ceil(input.seconds * 1_000)).then(() => "elapsed" as const);
  const woke = await Promise.race([elapsed, interrupted]);
  return woke === "elapsed" ? { waitedSeconds: input.seconds } : { interrupted: true };
}
