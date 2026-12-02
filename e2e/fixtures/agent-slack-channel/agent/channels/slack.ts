import { defaultSlackAuth, slackChannel } from "eve/channels/slack";

import { noteEdit } from "../lib/edits";
import { APP_POSTED_REPLY } from "../lib/replies";

export default slackChannel({
  threadContext: {},
  messageContext: { users: true },
  async onAppMention(ctx, message) {
    if (message.author?.isBot === true) {
      await ctx.thread.post(APP_POSTED_REPLY);
      return null;
    }
    return { auth: defaultSlackAuth(message, ctx) };
  },
  onMessageEdited(ctx, edit) {
    noteEdit(edit.message.channelId, edit.message.ts);
    const auth = defaultSlackAuth(edit.message, ctx);
    return auth === null ? null : { auth, guidance: "A person corrected an earlier reply." };
  },
});
