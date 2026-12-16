import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "Bundled workflow createWebhook accepts a public POST callback and preserves 202 response.",
  async test(t) {
    const turn = await t.send("CANARY_WF_WEBHOOK");
    turn.expectOk();
    turn.calledTool("webhook_deploy", {
      count: 1,
      output: /"callback":\{"service":"api"\}/u,
    });
    turn.noFailedCalls();
  },
});
