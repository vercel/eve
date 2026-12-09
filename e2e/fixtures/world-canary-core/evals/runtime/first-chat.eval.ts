import { defineEval } from "eve/evals";

export default defineEval({
  description: "Cold boot, SSE stream delivery, and plain text reply.",
  async test(t) {
    const turn = await t.send("CANARY_FIRST_CHAT_OK");
    turn.expectOk();
    turn.messageIncludes("CANARY_FIRST_CHAT_OK");
    turn.event("turn.settled", { count: 1, data: { outcome: "completed" } });
    turn.noFailedCalls();
  },
});
