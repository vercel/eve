import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { sandboxReply } from "../agent/lib/fixture";

const TURN_COUNT = 3;

export default defineEval({
  description:
    "Realistic agent: three turns that each write a file and run a command in the session's sandbox (Vercel Sandbox on Vercel, just-bash elsewhere).",
  tags: ["realistic", "workflow", "sandbox"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const accountId = `acct-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`SANDBOX ${accountId}`)
        : session.send(`SANDBOX ${accountId}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(sandboxReply(accountId)));
    }

    t.succeeded();
    t.calledTool("write_file", { count: TURN_COUNT });
    t.calledTool("bash", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
