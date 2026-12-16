import { defineEval } from "eve/evals";

export default defineEval({
  description: "In-flight tool cancellation settles cleanly and session accepts follow-up.",
  async test(t) {
    const session = await t.session();
    const live = await session.start("CANARY_WAIT_CANCEL");
    await live.waitForEvent("call.requested", {
      data: { capability: { name: "wait-for-cancellation" } },
    });
    await live.cancel();
    const cancelled = await live.result();
    cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
    cancelled.notEvent("turn.settled", { data: { outcome: "failed" } });

    const followUp = await session.send("CANARY_AFTER_CANCEL_OK");
    followUp.expectOk();
    followUp.messageIncludes("CANARY_AFTER_CANCEL_OK");
  },
});
