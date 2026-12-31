import { defineTool } from "eve/tools";
import { z } from "zod";

import { ASYNC_SIMULATED_DELAY_MS, sleepMs } from "../lib/scenarios";

export default defineTool({
  description: "Parallel fan-out worker tool with a short deterministic async step.",
  inputSchema: z.object({
    batch: z.string().describe("Fan-out batch identifier."),
    index: z.number().int().describe("Worker index within the batch."),
  }),
  async execute(input, ctx) {
    const startedAt = Date.now();
    await sleepMs(ASYNC_SIMULATED_DELAY_MS, ctx.abortSignal);
    return {
      batch: input.batch,
      finishedAt: Date.now(),
      index: input.index,
      startedAt,
    };
  },
});
