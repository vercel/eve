import type { SleepToolInput, SleepToolOutput } from "#tools/provided/sleep.js";

export interface SleepBodyContext {
  readonly abortSignal?: AbortSignal;
  sleep(ms: number): Promise<void>;
}

export async function sleepBody(
  input: SleepToolInput,
  ctx: SleepBodyContext,
): Promise<SleepToolOutput> {
  if (ctx.abortSignal?.aborted) return { interrupted: true };

  const elapsed = ctx.sleep(Math.ceil(input.seconds * 1_000)).then(() => "elapsed" as const);
  if (ctx.abortSignal === undefined) {
    await elapsed;
    return { waitedSeconds: input.seconds };
  }
  const interrupted = new Promise<"interrupted">((resolve) =>
    ctx.abortSignal!.addEventListener("abort", () => resolve("interrupted"), { once: true }),
  );
  const woke = await Promise.race([elapsed, interrupted]);
  return woke === "elapsed" ? { waitedSeconds: input.seconds } : { interrupted: true };
}
