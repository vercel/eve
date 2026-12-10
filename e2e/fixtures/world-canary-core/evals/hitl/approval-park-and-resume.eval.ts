import { defineEval } from "eve/evals";

export default defineEval({
  description: "HITL always() park/resume and once() session grant reuse across turns.",
  async test(t) {
    const s1 = await t.session();
    const parked = await s1.send("CANARY_GATE_ALWAYS");
    const req = parked.session.requireInteraction({ toolName: "gate" });
    const approved = await s1.respond([{ interactionId: req.interactionId, optionId: "approve" }]);
    approved.expectOk();
    approved.calledTool("gate", { count: 1, output: { executed: true, marker: "canary-gate" } });

    const s2 = await t.session();
    const pOnce = await s2.send("CANARY_GUARDED_ECHO:first");
    const rOnce = pOnce.session.requireInteraction({ toolName: "guarded-echo" });
    const first = await s2.respond([{ interactionId: rOnce.interactionId, optionId: "approve" }]);
    first.expectOk();
    first.calledTool("guarded-echo", { count: 1, output: { echoed: "first" } });

    const second = await s2.send("CANARY_GUARDED_ECHO:second");
    second.expectOk();
    second.notEvent("interaction.opened");
    second.calledTool("guarded-echo", { count: 1, output: { echoed: "second" } });
  },
});
