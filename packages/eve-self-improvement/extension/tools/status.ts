import { defineTool } from "eve/tools";
import { z } from "zod";
import extension from "../extension.js";
import { permitted } from "../lib/config.js";
import { weeklyFriction } from "../lib/friction.js";
import { store } from "../lib/store.js";
import type { Experiment, InvestigationRecord } from "../lib/types.js";

/** Shows private findings, experiments, and verification state to a caller the host authorizes. */
export default defineTool({
  deferred: true,
  description:
    "Inspect the private self-improvement ledger, pending PR/head, verification and next action. Set friction for the private weekly top three chat problems by distinct people instead. Only for callers the host authorizes (by default its configured owner in a private direct conversation).",
  availableInSubagents: false,
  inputSchema: z.object({
    friction: z
      .boolean()
      .optional()
      .describe(
        "Read only the last complete UTC week's top three chat frictions by distinct people. Requires opt-in and separate private access.",
      ),
  }),
  async execute(input, ctx) {
    const c = extension.config;
    if (!(await permitted(c, ctx, "status")))
      throw new Error(
        c.authorize
          ? "The host did not authorize this caller to read the evolution ledger, or another participant's message joined this turn"
          : "Read the evolution ledger as its configured owner in a private direct conversation",
      );
    if (input.friction) return { friction: await weeklyFriction(c, ctx) };
    const db = store(c),
      active = await db.active();
    const concise = (e: Experiment) => ({
      id: e.id,
      status: e.status,
      finding: e.finding,
      ...(e.triage?.length && { triage: e.triage }),
      candidate: e.candidate,
      reason: e.reason,
      checks: e.checks,
      release: e.release,
    });
    return {
      mode: c.policy.mode,
      active: active?.experiment ? concise(active.experiment) : null,
      recent: (await db.list<Experiment>("experiment:", 30)).map(concise),
      investigations: await db.list<InvestigationRecord>("investigation:", 30),
    };
  },
});
