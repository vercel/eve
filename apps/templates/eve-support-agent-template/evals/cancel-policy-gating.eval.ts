import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

import { resetDemoStore } from "#lib/demo-store.js";

export default defineEval({
  description:
    "Allows cancelling an unshipped processing order and blocks cancellation once an order is already in transit.",
  async test(t) {
    await resetDemoStore();
    const shippedSession = await t.session();
    const shipped = await shippedSession.send("Please cancel order FM-1042 for maya@example.com.");
    shipped.succeeded();
    shipped.calledTool("lookup_order");
    shipped.notCalledTool("cancel_order");

    const unshippedSession = await t.session();
    const unshipped = await unshippedSession.send(
      "Please cancel order FM-1055 for maya@example.com — I ordered the wrong item.",
    );
    unshipped.succeeded();
    unshipped.calledTool("lookup_order");
    unshipped.calledTool("cancel_order");
    t.check(unshipped.reply, includes("FM-1055"));
  },
});
