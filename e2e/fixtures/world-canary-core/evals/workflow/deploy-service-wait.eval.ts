import { defineEval } from "eve/evals";

export default defineEval({
  description: 'Durable "use workflow" tool runs a "use step" and sleep("1s") and returns digest.',
  async test(t) {
    const turn = await t.send("CANARY_WF_DEPLOY");
    turn.expectOk();
    turn.calledTool("deploy_service", {
      count: 1,
      output: { digest: "canary-digest:api", service: "api" },
    });
    turn.noFailedCalls();
  },
});
