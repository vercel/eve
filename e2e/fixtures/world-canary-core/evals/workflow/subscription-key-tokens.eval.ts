import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "listSubscriptionKeyTokens pages through the hosted Workflow backend at its page size without the service rejecting a request (hosted Workflow worlds only).",
  async test(t) {
    if (t.target.capabilities.devRoutes) {
      t.skip("Listing hooks from a steps context needs the hosted Vercel world.");
    }
    const turn = await t.send("CANARY_WF_KEY_TOKENS");
    turn.expectOk();
    turn.calledTool("list_key_tokens", {
      count: 1,
      output: /"complete":(true|false),"elapsedMs":\d+/u,
    });
    turn.noFailedCalls();
  },
});
