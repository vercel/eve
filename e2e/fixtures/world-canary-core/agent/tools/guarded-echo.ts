import { defineTool } from "eve/tools";
import { once } from "eve/tools/approval";
import { z } from "zod";

export default defineTool({
  approval: once(),
  description: "Once-gated canary echo tool.",
  execute: async ({ text }) => ({ echoed: text }),
  inputSchema: z.object({ text: z.string() }),
});
