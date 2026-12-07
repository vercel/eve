import { defineTool } from "eve/tools";
import { z } from "zod";
import extension from "../extension.js";
import { permitted } from "../lib/config.js";
import { store } from "../lib/store.js";
import type { Experiment } from "../lib/types.js";

/** Shows private findings, experiments, and verification state to a caller the host authorizes. */
export default defineTool({
  description:
    "Inspect the private self-improvement ledger, pending PR/head, verification and next action. Only for callers the host authorizes (by default its configured owner in a private direct conversation).",
  availableInSubagents: false,
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const c = extension.config;
    if (!(await permitted(c, ctx, "status")))
      throw new Error(
        c.authorize
          ? "The host did not authorize this caller to read the evolution ledger, or another participant's message joined this turn"
          : "Read the evolution ledger as its configured owner in a private direct conversation",
      );
    const db = store(c),
      active = await db.active();
    const concise = (e: Experiment) => ({
      id: e.id,
      status: e.status,
      finding: e.finding,
      candidate: e.candidate,
      reason: e.reason,
      checks: e.checks,
      release: e.release,
    });
    return {
      mode: c.policy.mode,
      cronUtc: c.cron,
      timezone: c.timezone ?? "UTC",
      active: active?.experiment ? concise(active.experiment) : null,
      recent: (await db.list<Experiment>("experiment:", 30)).map(concise),
    };
  },
});
