import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "listSubscriptionKeyTokens finds the subscription key hook this run just opened among all hooks of the hosted Workflow backend (hosted Workflow worlds only).",
  timeoutMs: 240_000,
  async test(t) {
    if (t.target.capabilities.devRoutes) {
      t.skip("Listing hooks from a steps context needs the hosted Vercel world.");
    }
    const marker = `e2e-${crypto.randomUUID()}`;
    const turn = await t.send(`CANARY_WF_KEY_TOKENS:${marker}`);
    turn.expectOk();
    turn.calledTool("list_key_tokens", {
      count: 1,
      output: new RegExp(`"matching":\\["eve:subscription-key:connection:${marker}:key"\\]`, "u"),
    });
    turn.noFailedCalls();
  },
});
