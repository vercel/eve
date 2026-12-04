import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { delegationReply } from "../agent/lib/fixture";

const TURN_COUNT = 3;

export default defineEval({
  description:
    "Realistic agent: three turns that each delegate to a researcher subagent (which searches the docs) and wait for its result.",
  tags: ["realistic", "workflow", "subagents"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const topic = `topic-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`DELEGATE ${topic}`)
        : session.send(`DELEGATE ${topic}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(delegationReply(topic)));
    }

    t.succeeded();
    t.calledTool("researcher", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
