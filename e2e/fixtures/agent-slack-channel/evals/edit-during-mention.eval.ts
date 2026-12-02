import { defineEval } from "eve/evals";
import { includes, satisfies } from "eve/evals/expect";
import { slackWorkspace } from "eve/evals/slack";

import { ANSWER, EDIT_NOTE } from "../agent/lib/replies";

export default defineEval({
  description:
    "A person edits an earlier reply while the bot answers their mention; onMessageEdited steers the edit into the running turn.",
  tags: ["slack", "channel"],

  async test(t) {
    if (t.target.kind !== "local") t.skip("The fake Slack workspace needs a local target.");

    const slack = await slackWorkspace(t, {
      users: { U_ALICE: "alice", U_BOB: "bob" },
      threads: [
        {
          channel: "C_DOCS",
          ts: "1.000100",
          messages: [
            {
              user: "U_BOB",
              text: "Do I have to approve every query?",
              files: ["cards.png"],
            },
            { user: "U_ALICE", ts: "1.000200", text: "Not related to user billing." },
          ],
        },
      ],
      files: { "cards.png": "evals/data/cards.png" },
    });

    const mention = await slack.mention({
      user: "U_ALICE",
      channel: "C_DOCS",
      threadTs: "1.000100",
      text: "why one approval per query?",
    });
    await mention.waitForEvent("call.requested");

    const edit = await slack.edit({
      user: "U_ALICE",
      channel: "C_DOCS",
      ts: "1.000200",
      text: "Not related to team user billing.",
    });
    t.check(
      edit.deliveries,
      satisfies<typeof edit.deliveries>(
        (deliveries) => deliveries.some((delivery) => delivery.sessionId === mention.sessionId),
        "onMessageEdited sent the edit to the mention's session",
      ),
    );

    const turn = await mention.result();
    turn.expectOk();

    const replies = slack.posts({ channel: "C_DOCS", threadTs: "1.000100", from: "bot" });
    t.check(replies.map((reply) => reply.text).join("\n"), includes(ANSWER));
    t.check(replies.map((reply) => reply.text).join("\n"), includes(EDIT_NOTE));
    t.calledTool("check_thread");
    t.succeeded();
  },
});
