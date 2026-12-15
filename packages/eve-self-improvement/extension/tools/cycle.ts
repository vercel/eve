import { defineTool } from "eve/tools";
import { z } from "zod";
import { DEFAULT_WINDOW_HOURS, MAX_WINDOW_HOURS, prepare, finish } from "../lib/controller.js";

/** Starts or resumes the cycle for a caller the host authorizes. */
export default defineTool({
  deferred: true,
  description:
    "Start or resume the self-improvement cycle: analyze recent runs over a window (default 24 hours), report findings, and open a tested PR when the evidence justifies one. Runs for a caller the host authorizes, ad-hoc or from their own personal schedule (by default only its configured owner in a private conversation or personal schedule); the extension has no built-in schedule. Follow its returned coordinator delegation when work is pending, then report that coordinator's final result.",
  availableInSubagents: false,
  inputSchema: z.object({
    hours: z
      .number()
      .int()
      .min(1)
      .max(MAX_WINDOW_HOURS)
      .default(DEFAULT_WINDOW_HOURS)
      .describe("Evidence window to analyze, in hours before now."),
  }),
  async execute(input, ctx) {
    const next = await prepare(ctx, { hours: input.hours });
    if (next.action === "done") return finish(next.lease, next.report);
    return {
      status: "delegated",
      agent: `${next.prefix}coordinator`,
      instruction:
        "Delegate to this coordinator via eve__tool (find its schema with eve__search if needed) to resume the stored experiment. It uses the step tool to enforce every gate. Its final result, not this start receipt, determines the outcome.",
    };
  },
});
