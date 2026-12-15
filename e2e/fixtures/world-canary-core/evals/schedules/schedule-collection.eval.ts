import { defineEval } from "eve/evals";

export default defineEval({
  description:
    "Dynamic schedule collection creates, invokes on dev/Postgres worlds (skips on Vercel), and delivers through outbox.",
  async test(t) {
    if (!t.target.capabilities.devRoutes) {
      t.skip("Schedule collection invocation requires dev routes.");
    }
    const turn = await t.send("CANARY_SCHEDULE_CREATE");
    turn.expectOk();
    const approval = turn.session.requireInteraction({
      display: "confirmation",
      toolName: "schedule__requests__create",
    });
    const created = await turn.session.respond([
      { interactionId: approval.interactionId, optionId: "approve" },
    ]);
    created.expectOk();
    created.session.calledTool("schedule__requests__create", { count: 1, status: "completed" });

    const manual = await t.send("CANARY_SCHEDULE_INVOKE");
    manual.expectOk();
    const output = manual.toolCalls.find((call) => call.name === "invoke-schedule")?.output as
      | { sessionId?: string }
      | undefined;
    if (typeof output?.sessionId !== "string") {
      throw new Error("Schedule invocation did not return dispatched sessionId.");
    }
    const scheduled = t.target.attach(output.sessionId);
    await scheduled.nextTurn();
    scheduled.succeeded();
    scheduled.calledTool("record-email", {
      count: 1,
      output: { accepted: true, recipient: "alice@example.test" },
    });
    const delivered = await t.send("CANARY_SCHEDULE_DELIVERY");
    delivered.expectOk();
    delivered.messageIncludes("CANARY_SCHEDULE_EXECUTED_OK");
  },
});
