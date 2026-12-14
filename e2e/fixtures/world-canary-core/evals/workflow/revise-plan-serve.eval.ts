import { defineEval } from "eve/evals";

export default defineEval({
  description: 'Durable "use workflow" serve mode retains state across taskId continuations.',
  async test(t) {
    const session = await t.session();
    const first = await session.send("CANARY_WF_REVISE_1");
    first.expectOk();
    first.messageIncludes("rev:v1");

    const second = await session.send("CANARY_WF_REVISE_2");
    second.expectOk();
    second.messageIncludes("rev:v1");
    second.messageIncludes("rev:v2");
  },
});
