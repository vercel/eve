import { defineEval } from "eve/evals";

export default defineEval({
  description: 'Durable "use workflow" task mode delivers background result via eve__task_wait.',
  async test(t) {
    const turn = await t.send("CANARY_WF_STAGE");
    turn.expectOk();
    turn.messageIncludes("billing");
    turn.noFailedCalls();
  },
});
