import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "listSubscriptionKeyTokens reads a live subscription key hook from the Workflow backend at its page size and skips an unrelated hook.",
  async test(t) {
    const marker = `e2e-${crypto.randomUUID()}`;
    const turn = await t.send(`CANARY_WF_KEY_TOKENS:${marker}`);
    turn.expectOk();
    turn.calledTool("list_key_tokens", {
      count: 1,
      output: new RegExp(
        `"matching":\\["eve:subscription-key:connection:${marker}:key"\\],"total":\\d+`,
        "u",
      ),
    });
    turn.noFailedCalls();
  },
});
