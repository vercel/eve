import { defineEval } from "eve/evals";

export default defineEval({
  description: "Steering ends a durable sleep tool early without cancelling the turn.",
  async test(t) {
    const session = await t.session();
    const live = await session.start("CANARY_WF_SLEEP");
    await live.waitForEvent("call.requested", {
      data: { capability: { name: "sleep" } },
    });
    const wake = await live.session.start("CANARY_WAKE_SLEEP", { turnPolicy: "steer" });
    const turn = await live.result();
    await wake.result();
    turn.expectOk();
    turn.notEvent("turn.settled", { data: { outcome: "cancelled" } });
    turn.messageIncludes("CANARY_WAKE_SLEEP");
  },
});
