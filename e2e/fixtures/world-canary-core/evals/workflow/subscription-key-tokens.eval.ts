import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "listSubscriptionKeyTokens reads a live subscription key hook from the Workflow backend at its page size and skips an unrelated hook (hosted Workflow worlds only).",
  async test(t) {
    if (t.target.capabilities.devRoutes) {
      t.skip("Listing hooks from a steps context needs the hosted Vercel world.");
    }
    const marker = `e2e-${crypto.randomUUID()}`;
    const turn = await t.send(`CANARY_WF_KEY_TOKENS:${marker}`);
    turn.expectOk();
    turn.calledTool("list_key_tokens", {
      count: 1,
      output: new RegExp(
        `"matching":\\["eve:subscription-key:connection:${marker}:key"\\],"total":\\d+,"complete":true`,
        "u",
      ),
    });
    turn.noFailedCalls();
  },
});
