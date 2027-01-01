import { defineEval } from "eve/evals";

export default defineEval({
  description: "A bundled Code Mode program keeps its subagent exclusion across an approval.",
  async test(t) {
    const parked = await t.send(
      "CANARY_WF_BATCH Alice checks that the plan is ready before asking Bob for a separate review.",
    );
    const gate = parked.session.requireInteraction({ toolName: "gate" });
    const resumed = await parked.session.respond([
      { interactionId: gate.interactionId, optionId: "approve" },
    ]);
    resumed.expectOk();
    resumed.calledTool("workflow", {
      count: 1,
      output: { calls: { completed: 1 }, result: { marker: "ready", review: "rejected" } },
    });
    resumed.notEvent("child.opened");
  },
});
