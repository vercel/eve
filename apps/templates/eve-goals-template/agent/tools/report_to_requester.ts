import { defineTool } from "eve/tools";
import { z } from "zod";
import slack from "../channels/slack.ts";
import { inGoalThread } from "../lib/goal.ts";
import { parseRequester } from "../lib/requester.ts";

export default defineTool({
  description:
    "Send an update or a question about this goal to the Slack thread where the person asked for " +
    "it. Copy `requester` exactly from the goal card's `Requester:` line. Use it for results " +
    "people should see and for decisions only they can make, not for routine progress.",
  inputSchema: z.object({
    requester: z
      .string()
      .min(1)
      .describe("The goal card's `Requester:` value, such as `slack:T…/C…/1712….123`."),
    message: z.string().min(1).max(4000),
  }),
  outputSchema: z.object({ sent: z.boolean() }),
  availableInSubagents: false,
  async execute({ requester, message }, ctx) {
    if (!inGoalThread(ctx.channel))
      throw new Error("report_to_requester works only in a goal thread.");
    const target = parseRequester(requester);
    if (!target) throw new Error("`requester` must be the goal card's `Requester:` value.");
    await ctx
      .to(slack, {
        channelId: target.channelId,
        installationTeamId: target.teamId,
        threadTs: target.threadTs,
      })
      .send(
        [
          "Update from a goal you're working on (sent by the goal's own thread, not a person).",
          "Pass it on to the person in this thread briefly, in your own words. If it asks a",
          "question, ask it; when they answer, relay it with `board__schedule` in the goal thread.",
          "",
          message,
        ].join("\n"),
        {
          auth: ctx.session.auth.current,
          idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
        },
      );
    return { sent: true };
  },
});
