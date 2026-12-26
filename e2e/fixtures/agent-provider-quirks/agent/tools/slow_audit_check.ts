import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Start a long-running release check that waits until cancelled.",
  inputSchema: z.strictObject({}),
  async execute(_input, ctx) {
    await new Promise<void>((resolve, reject) => {
      if (ctx.abortSignal?.aborted) {
        reject(ctx.abortSignal.reason ?? new Error("cancelled"));
        return;
      }
      const timer = setTimeout(resolve, 60_000);
      ctx.abortSignal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(ctx.abortSignal?.reason ?? new Error("cancelled"));
        },
        { once: true },
      );
    });
    return { completed: true };
  },
});
