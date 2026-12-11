import { defineEval } from "eve/evals";
import { z } from "zod";

export default defineEval({
  description: "Recursive Client call returns structured outputSchema result across deployment.",
  timeoutMs: 180_000,
  async test(t) {
    const turn = await t.send("CANARY_CALL_CHILD");
    turn.expectOk();
    const call = turn.requireToolCall("call_child");
    const { sessionId } = call.output as { sessionId: string };
    const child = await t.target.attach(sessionId).watch().result();
    child.expectOk();
    child.outputMatches(z.object({ answer: z.literal("client-recursion-ok") }));
    turn.calledTool("call_child", {
      output: /"data":\{"answer":"client-recursion-ok"\}/u,
    });
    turn.noFailedCalls();
  },
});
