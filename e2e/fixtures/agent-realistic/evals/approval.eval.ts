import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

import { approvalReply } from "../agent/lib/fixture";

const TURN_COUNT = 2;

export default defineEval({
  description:
    "Realistic agent: two turns exercising HITL tool approval (pause, approval delivery, resume, and tool execution).",
  tags: ["realistic", "workflow", "hitl"],

  async test(t) {
    const session = await t.session();
    for (let turnNumber = 1; turnNumber <= TURN_COUNT; turnNumber += 1) {
      const invoiceId = `INV-${turnNumber}`;
      const parked = await session.send(`REFUND ${invoiceId}`);
      session.requireInteraction({ display: "confirmation", toolName: "issue_refund" });
      parked.event("turn.paused", { count: 1 });

      const resumed = await session.respondAll("approve");
      const turn = resumed.expectOk();
      await t.require(turn.reply, equals(approvalReply(invoiceId)));
    }

    t.succeeded();
    t.calledTool("issue_refund", { count: TURN_COUNT, status: "completed" });
    t.event("interaction.settled", { count: TURN_COUNT });
    t.event("turn.settled", { count: TURN_COUNT, data: { outcome: "completed" } });
  },
});
