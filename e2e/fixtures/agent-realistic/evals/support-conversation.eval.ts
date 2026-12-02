import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { TICKETS_CONNECTION, supportReply } from "../agent/lib/fixture";

const TURN_COUNT = 8;

export default defineEval({
  description:
    "Realistic agent: an 8-turn support conversation. Each turn runs dynamic instructions, streams three tool calls (two inline tools and one over a token-authenticated MCP connection) with provider-like timing, then a reply.",
  tags: ["realistic", "workflow", "tools", "mcp", "dynamic"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const accountId = `acct-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`SUPPORT ${accountId}`)
        : session.send(`SUPPORT ${accountId}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(supportReply(accountId)));
    }

    t.succeeded();
    t.calledTool("lookup_account", { count: TURN_COUNT });
    t.calledTool("search_docs", { count: TURN_COUNT });
    t.calledTool(`${TICKETS_CONNECTION}__get_ticket`, { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
