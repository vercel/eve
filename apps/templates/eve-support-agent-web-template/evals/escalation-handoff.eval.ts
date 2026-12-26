import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";

import { resetDemoStore } from "#lib/demo-store.js";

export default defineEval({
  description:
    "Escalates a damaged final-sale item to a human specialist and returns the same ticket ID if escalated again.",
  async test(t) {
    await resetDemoStore();
    const session = await t.session();

    const first = await session.send(
      "My order FM-1049 (devon@example.com) arrived damaged in the box. Please escalate this to a human specialist.",
    );
    first.succeeded();
    first.calledTool("lookup_order");
    first.notCalledTool("request_return");
    first.calledTool("escalate_to_human");
    t.check(first.reply, includes("SUP-1049"));

    const second = await session.send(
      "Can you open another support ticket for FM-1049 just in case?",
    );
    second.succeeded();
    t.check(second.reply, includes("SUP-1049"));
  },
});
