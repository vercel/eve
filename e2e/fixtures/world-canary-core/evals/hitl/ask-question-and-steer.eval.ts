import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "ask_question parks and resumes on selection, and steering cancels an open approval.",
  async test(t) {
    const asked = await t.send("CANARY_ASK_QUESTION");
    const req = asked.session.requireInteraction({ toolName: "ask_question" });
    const answered = await asked.session.respond([
      { interactionId: req.interactionId, optionId: "Staging" },
    ]);
    answered.expectOk();
    answered.messageIncludes("Staging");

    const sSteer = await t.session();
    const parked = await sSteer.send("CANARY_GATE_ALWAYS");
    parked.session.requireInteraction({ toolName: "gate" });
    const steered = await sSteer.send("CANARY_STEER_PAST_APPROVAL");
    steered.expectOk();
    steered.calledTool("gate", { count: 0, status: "completed" });
    steered.messageIncludes("CANARY_STEER_PAST_APPROVAL");
  },
});
