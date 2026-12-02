import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import { slackWorkspace } from "eve/evals/slack";

import { APP_POSTED_REPLY } from "../agent/lib/replies";

export default defineEval({
  description:
    "A person mentions the bot through a Slack app; onAppMention sees the app's bot fields and drops the mention.",
  tags: ["slack", "channel"],

  async test(t) {
    if (t.target.kind !== "local") t.skip("The fake Slack workspace needs a local target.");

    const slack = await slackWorkspace(t, { users: { U_ALICE: "alice" } });
    const mention = await slack.sendMention({
      user: "U_ALICE",
      channel: "C_DOCS",
      text: "summarize this channel",
      app: { name: "release-kit" },
    });

    t.check(mention.deliveries.length, equals(0));
    const replies = slack.posts({ channel: "C_DOCS", threadTs: mention.ts, from: "bot" });
    t.check(replies.map((reply) => reply.text).join("\n"), includes(APP_POSTED_REPLY));
  },
});
