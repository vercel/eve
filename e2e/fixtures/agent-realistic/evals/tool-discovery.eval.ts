import { SEARCH_TOOL } from "@eve-e2e/config/catalog-tools";
import { defineEval, type EveEvalSession } from "eve/evals";
import { equals } from "eve/evals/expect";

import { discoveryReply } from "../agent/lib/fixture";

const TURN_COUNT = 3;

export default defineEval({
  description:
    "Realistic agent: three turns that search the deferred tool catalog with eve__search and invoke a deferred tool through eve__tool.",
  tags: ["realistic", "workflow", "deferred-tools"],

  async test(t) {
    let session: EveEvalSession | undefined;
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const invoiceId = `INV-${turnNumber}`;
      const result = await (session === undefined
        ? t.send(`DISCOVER ${invoiceId}`)
        : session.send(`DISCOVER ${invoiceId}`));
      session ??= result.session;
      const turn = result.expectOk();
      await t.require(turn.reply, equals(discoveryReply(invoiceId)));
    }

    t.succeeded();
    t.calledTool(SEARCH_TOOL, { count: TURN_COUNT });
    t.calledTool("lookup_invoice", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
