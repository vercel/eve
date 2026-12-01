import { defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";
import { getChannelWatchStore } from "#lib/channel-watch/store.ts";
import {
  channelWatchCaller,
  channelWatchFailure,
} from "#lib/channel-watch/tool.ts";
import { normalizeSlackChannelId } from "#lib/slack/parse.ts";

const unwatchSlackChannelInputSchema = z.object({
  channel: z
    .string()
    .min(1)
    .describe(
      "Slack channel ID, channel mention, or Slack permalink to stop watching."
    ),
});

export default defineTool({
  approval: always(),
  description:
    "Stop watching a Slack channel. New messages will no longer start investigations.",
  async execute(input, ctx) {
    const caller = channelWatchCaller(ctx.session.auth.current);
    if ("error" in caller) {
      return caller;
    }

    try {
      const channelId = normalizeSlackChannelId(input.channel);
      await getChannelWatchStore().unwatch(ctx.session.auth.current, {
        channelId,
        teamId: caller.user.teamId,
      });
      return {
        channelId,
        message: `No longer watching channel ${channelId}.`,
        success: true,
      };
    } catch (error) {
      return channelWatchFailure(error, "unwatch");
    }
  },
  inputSchema: unwatchSlackChannelInputSchema,
});
