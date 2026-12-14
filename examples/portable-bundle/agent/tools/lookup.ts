import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Return the release notes for a version.",
  inputSchema: z.object({ version: z.string() }),
  execute: async ({ version }) => `Release ${version}: three changes.`,
});
