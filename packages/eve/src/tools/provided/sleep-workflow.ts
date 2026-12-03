import type { WorkflowToolContext } from "#public/tools/index.js";
import { sleep } from "#public/workflow/index.js";
import { sleepBody } from "#tools/provided/sleep-body.js";
import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";

/** Waits durably, and stops early when a new message arrives. */
export async function executeSleepTool(
  input: SleepToolInput,
  ctx: WorkflowToolContext,
): Promise<SleepToolOutput> {
  "use workflow";

  return await sleepBody(input, { abortSignal: ctx.abortSignal, sleep });
}
