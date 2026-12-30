import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description:
    "Run an upstream release check that currently reports a deterministic service error.",
  inputSchema: z.strictObject({
    target: z.string(),
  }),
  async execute({ target }) {
    throw new Error(`Audit service unavailable for ${target} (code UPSTREAM-503).`);
  },
});
