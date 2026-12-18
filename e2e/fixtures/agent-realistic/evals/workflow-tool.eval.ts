import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { workflowToolReply } from "../agent/lib/fixture";

const TURN_COUNT = 2;

export default defineEval({
  description:
    "Realistic agent: two turns running a durable workflow tool (defineWorkflowTool) with multiple steps and a workflow sleep.",
  tags: ["realistic", "workflow", "workflow-tools"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const accountId = `acct-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`WORKFLOW ${accountId}`)
        : session.send(`WORKFLOW ${accountId}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(workflowToolReply(accountId)));
    }

    t.succeeded();
    t.calledTool("escalate_ticket", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
