import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: always(),
  description: "Always-gated canary tool.",
  execute: async ({ marker }) => ({ executed: true, marker }),
  inputSchema: z.object({ marker: z.string() }),
});
