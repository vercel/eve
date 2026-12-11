import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: never(),
  description: "Waits until the current turn is cancelled.",
  execute(_input, ctx) {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve("wait-for-cancellation: fallback timeout");
      }, 90_000);
      const abort = (): void => {
        clearTimeout(timer);
        reject(ctx.abortSignal.reason);
      };
      if (ctx.abortSignal.aborted) {
        abort();
        return;
      }
      ctx.abortSignal.addEventListener("abort", abort, { once: true });
    });
  },
  inputSchema: z.object({}),
});
