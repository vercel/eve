import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: always(),
  description: "Ship a canary release after approval.",
  execute: async ({ release }) => ({ release, shipped: true }),
  inputSchema: z.object({ release: z.string() }),
});
