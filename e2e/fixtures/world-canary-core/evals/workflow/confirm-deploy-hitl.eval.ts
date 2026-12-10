import { defineEval } from "eve/evals";

export default defineEval({
  description: 'Durable "use workflow" generator yields progress around mid-body ctx.ask.',
  async test(t) {
    const parked = await t.send("CANARY_WF_CONFIRM");
    const req = parked.session.requireInteraction({ kind: "question" });
    const resumed = await parked.session.respond([
      { interactionId: req.interactionId, optionId: "approve" },
    ]);
    resumed.expectOk();
    resumed.calledTool("confirm_deploy", {
      count: 1,
      output: { approved: true, service: "ledger" },
    });
    resumed.noFailedCalls();
  },
});
