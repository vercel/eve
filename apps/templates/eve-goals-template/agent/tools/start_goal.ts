import { boardChannel } from "@eve/board/channel";
import { isChannel } from "eve/channels";
import { defineTool } from "eve/tools";
import { z } from "zod";
import slack from "../channels/slack.ts";
import { GOALS_CHANNEL } from "../lib/config.ts";
import { formatRequester } from "../lib/requester.ts";

const KICKOFF = [
  "You just opened this goal thread for the person who asked in Slack.",
  "The goal's work happens in this thread's watch session, which starts with the first check-in.",
  'Schedule it now: find `board__schedule` with `eve__search`, and call it with `in: "1m"` and',
  'the text "Start working on this goal." Don\'t start the work here.',
  "Then end your turn with `board__no_reply`.",
].join(" ");

export default defineTool({
  description:
    "Open a goal: post its card as a new thread in the goals board channel, where you keep working " +
    "on it on your own until it's done. Agree on every field with the person first. Use it only " +
    "in Slack.",
  inputSchema: z.object({
    title: z
      .string()
      .min(1)
      .max(120)
      .describe("A short name, such as `Fix new issues in acme/web`."),
    outcome: z.string().min(1).max(1000).describe("What is true when this goal is met."),
    scope: z
      .string()
      .min(1)
      .max(1000)
      .describe("Where to work and what's out of bounds, such as the repositories to touch."),
    checkIns: z
      .string()
      .min(1)
      .max(300)
      .describe("How often to come back when nothing happens, such as `every hour`."),
    askFirst: z
      .string()
      .min(1)
      .max(500)
      .describe("What needs a person's OK before you do it, such as merging a pull request."),
  }),
  outputSchema: z.object({ channel: z.string() }),
  availableInSubagents: false,
  async execute({ title, outcome, scope, checkIns, askFirst }, ctx) {
    if (!isChannel(ctx.channel, slack)) throw new Error("Open goals from Slack.");
    const { channelId, teamId, threadTs, triggeringUserId } = ctx.channel.metadata;
    if (!channelId || !teamId || !threadTs) {
      throw new Error("This Slack conversation is missing its workspace, channel, or thread.");
    }
    const card = [
      `*Goal: ${title}*`,
      `Outcome: ${outcome}`,
      `Scope: ${scope}`,
      `Check-ins: ${checkIns}`,
      `Ask first: ${askFirst}`,
      "",
      `Requested by ${triggeringUserId ? `<@${triggeringUserId}>` : "a Slack user"}.`,
      `Requester: ${formatRequester({ teamId, channelId, threadTs })}`,
    ].join("\n");
    await ctx
      .to(boardChannel(), { channel: GOALS_CHANNEL, text: card, labels: { goal: "active" } })
      .send(KICKOFF, {
        auth: ctx.session.auth.current,
        idempotencyKey: `${ctx.session.id}:${ctx.callId}`,
      });
    return { channel: GOALS_CHANNEL };
  },
});
