import { sleep as workflowSleep } from "#compiled/@workflow/core/index.js";
import type * as R from "#execution/core/tool-registration.js";
import { EMPTY_TOOL_DIRECTORY } from "#shared/harness-definition.js";
import type { JsonValue } from "#shared/json.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";

const sleepOrAbort = (ms: number, sig: AbortSignal): Promise<boolean> =>
  sig.aborted
    ? Promise.resolve(false)
    : Promise.race([
        workflowSleep(ms).then(() => true),
        new Promise<false>((r) => sig.addEventListener("abort", () => r(false), { once: true })),
      ]);

export async function runResumableToolWorkflow<I, S extends JsonValue, O>(
  spec: R.ResumableToolSpec<I, S, O>,
  input: I,
  ctx: WorkflowToolContext,
): Promise<O> {
  let tick = Date.now();
  const sig = ctx.abortSignal;
  const rCtx: R.ResumableToolContext = {
    callId: ctx.callId,
    getSandbox: ctx.getSandbox,
    now: () => tick,
    signal: sig,
    toolDirectory: EMPTY_TOOL_DIRECTORY,
  };
  const cancel = async (s: S) => ((await spec.onCancel?.(s, rCtx)) ?? { interrupted: true }) as O;
  if (sig?.aborted) return await cancel(null as S);
  for (let tr = await spec.start(input, rCtx); ;) {
    if ("done" in tr) return tr.done;
    const { state, wait } = "detach" in tr ? tr.detach : tr;
    if (!wait) return ("detach" in tr ? tr.detach.receipt : undefined) as O;
    let ev: R.ToolWakeEvent = { kind: "hook", payload: null };
    if ("wakeAt" in wait && wait.wakeAt !== undefined) {
      if (!(await sleepOrAbort(Math.max(0, Math.ceil(wait.wakeAt - tick)), sig)))
        return await cancel(state);
      ev = { kind: "wake", now: (tick = Date.now()) };
    } else if ("ask" in wait) {
      const a = await ctx.ask(wait.ask);
      if (a.status === "cancelled") return await cancel(state);
      ev = { answer: a.status === "unavailable" ? { unavailable: true } : a, kind: "answer" };
    } else if (!("hook" in wait)) throw new Error("Unsupported resumable wait.");
    tr = await spec.resume(state, ev, rCtx);
  }
}
