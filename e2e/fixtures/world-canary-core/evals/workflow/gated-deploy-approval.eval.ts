import { defineEval } from "eve/evals";

export default defineEval({
  description: 'Approval-gated "use workflow" tool runs only after approval and not after denial.',
  async test(t) {
    const sDeny = await t.session();
    const pDeny = await sDeny.send("CANARY_WF_GATED");
    const rDeny = pDeny.session.requireInteraction({ toolName: "gated_deploy" });
    const denied = await sDeny.respond([{ interactionId: rDeny.interactionId, optionId: "deny" }]);
    denied.expectOk();
    denied.calledTool("gated_deploy", { count: 1, status: "rejected" });

    const sOk = await t.session();
    const pOk = await sOk.send("CANARY_WF_GATED");
    const rOk = pOk.session.requireInteraction({ toolName: "gated_deploy" });
    const approved = await sOk.respond([{ interactionId: rOk.interactionId, optionId: "approve" }]);
    approved.expectOk();
    approved.calledTool("gated_deploy", {
      count: 1,
      output: { approved: true, digest: "canary-digest:payments", service: "payments" },
    });
  },
});
