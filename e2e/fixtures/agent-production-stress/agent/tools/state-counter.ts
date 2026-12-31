import { defineTool } from "eve/tools";
import { z } from "zod";

import { catalogCounterState } from "../lib/scenarios";

export default defineTool({
  description: "Updates the durable session state counter for catalog stress turns.",
  inputSchema: z.object({
    key: z.string().describe("Turn key recorded in durable state."),
  }),
  execute(input) {
    catalogCounterState.update((current) => ({
      lastKey: input.key,
      updates: current.updates + 1,
    }));
    return catalogCounterState.get();
  },
});
