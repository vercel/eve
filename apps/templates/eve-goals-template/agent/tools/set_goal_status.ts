import { defineTool } from "eve/tools";
import { z } from "zod";
import { goalLoop, inGoalThread } from "../lib/goal.ts";
import { withStatus } from "../lib/loop.ts";

export default defineTool({
  description:
    "Record where this goal stands: `active` while you keep working on it, `paused` while it waits " +
    "for a person, or `done` when its outcome holds or it can't be reached. Only active goals must " +
    "keep a check-in scheduled. Use it only in a goal thread, and say why in `reason`.",
  inputSchema: z.object({
    status: z.enum(["active", "paused", "done"]),
    reason: z.string().min(1).max(500),
  }),
  outputSchema: z.object({ status: z.enum(["active", "paused", "done"]) }),
  async execute({ status }, ctx) {
    if (!inGoalThread(ctx.channel)) throw new Error("set_goal_status works only in a goal thread.");
    goalLoop.update((loop) => withStatus(loop, status));
    return { status };
  },
});
