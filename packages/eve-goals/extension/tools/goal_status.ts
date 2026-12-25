import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { resolveGoalsHost } from "../lib/default-host.ts";
import { sameGoalScope } from "../lib/host.ts";
import { GoalInputError, goalFailure as failure } from "../lib/input-error.ts";
import {
  buildGoalStatusDigest,
  requireGoalParticipant,
  requireGoalRuntime,
  resolveBundledGoalTool,
} from "../lib/goal-tools.ts";

/** Read-only digest of the current goal: state, score, spend vs budget, experiments, and open decisions. */
export const goalStatusTool = defineTool({
  description:
    "Read-only digest of the current goal reconstructed from the /events ledger and goal row: state, incumbent commit and score, target, experiments by state, experiments in flight, settled experiment IDs, rejects since last keep, failing checks, open decisions, spend vs budget, and deadline. Accessible to the goal's orchestrator and verifier. Call this at the start of every orchestrator turn so fresh sessions reconstruct state cleanly without transcript continuity.",
  inputSchema: z.object({}),
  execute: async (_input, ctx) => {
    try {
      const host = resolveGoalsHost();
      const turn = await host.turnOf(ctx);
      const runtime = requireGoalRuntime(host.runtime());
      const slug = requireGoalParticipant(turn);
      const goal = await runtime.getGoal(slug);
      if (!goal || goal.ownerUserId !== turn.owner.userId || !sameGoalScope(goal, turn.owner)) {
        throw new GoalInputError(`No such goal "${slug}".`, 404);
      }
      const events = await runtime.listProgress(slug);
      const digest = buildGoalStatusDigest(goal, events, Date.now());
      return { ok: true, ...digest };
    } catch (error) {
      return failure(error);
    }
  },
});

/** Dynamic goal_status entry that returns the bundled status tool for the active agent. */
export default defineDynamic((ctx) =>
  resolveBundledGoalTool(
    ctx,
    { get: (id) => resolveGoalsHost().findAgent(id) },
    "goal_status",
    goalStatusTool,
  ),
);
