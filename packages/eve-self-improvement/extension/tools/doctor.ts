import { defineTool } from "eve/tools";
import { z } from "zod";
import extension from "../extension.js";
import { permitted } from "../lib/config.js";
import { checkReadiness } from "../lib/readiness.js";

/** Checks setup and observed provider execution for a caller the host authorizes. */
export default defineTool({
  deferred: true,
  description:
    "Verify self-improvement setup against real storage, Vercel Agent Runs and GitHub. Reports passed/failed/unavailable/pending separately; set checkout to also check out the repository in a real Vercel Sandbox, and production for an authenticated production smoke. Only for callers the host authorizes (by default its configured owner).",
  availableInSubagents: false,
  inputSchema: z.object({
    checkout: z
      .boolean()
      .default(false)
      .describe("Also create a Vercel Sandbox and check out the repository at its current head."),
    sandbox: z.boolean().optional().describe("Deprecated alias for checkout."),
    production: z.boolean().default(false),
  }),
  async execute(input, ctx) {
    if (!(await permitted(extension.config, ctx, "doctor")))
      throw new Error(
        "Only a caller the host authorizes, or the configured owner, can inspect setup, and not while another participant's message joined this turn",
      );
    const options = {
      sandbox: input.checkout || input.sandbox === true,
      production: input.production,
    };
    return { checks: await checkReadiness(extension.config, options) };
  },
});
