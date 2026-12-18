import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { dynamicAndSkillsReply } from "../agent/lib/fixture";

const TURN_COUNT = 3;

export default defineEval({
  description:
    "Realistic agent: three turns exercising a dynamic tool (defineDynamic) and both static (SKILL.md) and dynamic (defineDynamic) deferred skills via eve__skill.",
  tags: ["realistic", "workflow", "dynamic", "skills"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const accountId = `acct-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`DYNAMIC ${accountId}`)
        : session.send(`DYNAMIC ${accountId}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(dynamicAndSkillsReply(accountId)));
    }

    t.succeeded();
    t.calledTool("dynamic_entitlements", { count: TURN_COUNT });
    t.calledSkill("triage", { count: TURN_COUNT });
    t.calledSkill("tenant-playbook", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
