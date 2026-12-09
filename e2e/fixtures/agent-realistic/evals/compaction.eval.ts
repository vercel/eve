import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

import { compactionReply } from "../agent/lib/fixture";

export default defineEval({
  description:
    "Realistic agent: two turns followed by explicit session compaction (/compact) and a post-compaction follow-up turn.",
  tags: ["realistic", "workflow", "compaction"],

  async test(t) {
    const session = await t.session();
    for (const accountId of ["acct-1", "acct-2"]) {
      const result = await session.send(`COMPACT ${accountId}`);
      const turn = result.expectOk();
      await t.require(turn.reply, equals(compactionReply(accountId)));
    }

    const liveCompaction = t.target
      .attach(session.id, { startIndex: session.state!.streamIndex })
      .watch({ until: (event) => event.type === "context.settled" });
    const response = await t.target.fetch(
      `/eve/v1/session/${encodeURIComponent(session.id)}/compact`,
      { body: "{}", headers: { "content-type": "application/json" }, method: "POST" },
    );
    if (!response.ok) {
      throw new Error(
        `Compacting the session failed (${response.status}): ${await response.text()}`,
      );
    }
    const compacted = await liveCompaction.result();
    compacted.event("context.settled", {
      count: 1,
      data: { kind: "compaction", outcome: "completed" },
    });

    const after = await session.send("COMPACT acct-3");
    const turn = after.expectOk();
    await t.require(turn.reply, equals(compactionReply("acct-3")));

    t.succeeded();
    t.calledTool("lookup_account", { count: 3 });
    t.event("turn.settled", { count: 3, data: { outcome: "completed" } });
  },
});
