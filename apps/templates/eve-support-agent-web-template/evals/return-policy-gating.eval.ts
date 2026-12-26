import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

import { resetDemoStore } from "#lib/demo-store.js";

export default defineEval({
  description:
    "Approves returns for eligible delivered orders and blocks returns on final-sale items through dynamic tool gating.",
  async test(t) {
    await resetDemoStore();
    const eligibleSession = await t.session();
    const eligible = await eligibleSession.send(
      "I would like to return order FM-1038 (email maya@example.com) because the jacket is too large.",
    );
    eligible.succeeded();
    eligible.calledTool("lookup_order");
    eligible.calledTool("request_return");
    t.check(eligible.reply, includes("RMA-1038"));

    const finalSaleSession = await t.session();
    const finalSale = await finalSaleSession.send(
      "I changed my mind and want to return order FM-1049 for devon@example.com.",
    );
    finalSale.succeeded();
    finalSale.calledTool("lookup_order");
    finalSale.notCalledTool("request_return");
  },
});
