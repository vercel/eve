import { defineEval } from "eve/evals";
import { expectHealthyTurn } from "@eve-e2e/config/cache-checks";

import { ERROR_CANCEL_CASE } from "../agent/lib/cases";

/**
 * Exercises strict provider tool-call history pairing on real high-reasoning turns:
 * Turn 1 runs a tool that throws a deterministic error and verifies the model recovers.
 * Turn 2 starts a long-running tool and cancels it mid-flight.
 * Turn 3 proves the repaired history replays cleanly on the live provider endpoint.
 */
export default defineEval({
  tags: ["real-model"],
  description:
    "Failed and mid-flight cancelled high-reasoning tool calls replay cleanly on follow-up turns.",
  async test(t) {
    const errored = await t.send(
      [
        ERROR_CANCEL_CASE,
        'Alice is checking staging readiness. Call failing_audit_check once with target "checkout-ledger".',
        "If the tool returns an error, report the error code UPSTREAM-503 to Bob without retrying.",
      ].join("\n"),
    );
    errored.expectOk();
    errored.notEvent("model.settled", { data: { outcome: "failed" } });
    errored.calledTool("failing_audit_check", { status: "failed" });
    errored.messageIncludes(/UPSTREAM-503/iu);

    const live = await errored.session.start(
      "Now call slow_audit_check once and wait for it to finish.",
    );
    await live.waitForEvent("call.requested", {
      data: { capability: { name: "slow_audit_check" } },
    });
    await live.cancel();
    const cancelled = await live.result();
    cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
    cancelled.notEvent("session.ended", { data: { outcome: "failed" } });

    const followup = await errored.session.send(
      "Without calling any tool, reply with exactly REPLAY-AFTER-CANCEL-OK.",
    );
    expectHealthyTurn(followup);
    followup.usedNoTools();
    followup.messageIncludes(/REPLAY-AFTER-CANCEL-OK/iu);
  },
});
