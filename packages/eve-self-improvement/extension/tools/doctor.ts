import { defineTool } from "eve/tools";
import { z } from "zod";
import extension from "../extension.js";
import { permitted } from "../lib/config.js";
import { checkReadiness } from "../lib/readiness.js";

/** Checks setup and observed provider execution for a caller the host authorizes. */
export default defineTool({
  description:
    "Verify self-improvement setup against real storage, Vercel Agent Runs and GitHub. Reports passed/failed/unavailable/pending separately; can exercise a real sandbox and authenticated production smoke. Only for callers the host authorizes (by default its configured owner).",
  availableInSubagents: false,
  inputSchema: z.object({
    sandbox: z.boolean().default(false),
    production: z.boolean().default(false),
  }),
  async execute(input, ctx) {
    if (!(await permitted(extension.config, ctx, "doctor")))
      throw new Error(
        "Only a caller the host authorizes, or the configured owner, can inspect setup",
      );
    return { checks: await checkReadiness(extension.config, input) };
  },
});
