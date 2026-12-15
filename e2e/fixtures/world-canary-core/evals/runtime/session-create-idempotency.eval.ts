import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

export default defineEval({
  description: "Session creation with the same operationId returns the exact same session.",
  async test(t) {
    const operationId = `canary-op-${crypto.randomUUID()}`;
    const first = await t.target.fetch("/eve/v1/session", {
      body: JSON.stringify({ message: "CANARY_IDEM_OK", operationId }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    if (!first.ok) throw new Error(`First create failed (${first.status}): ${await first.text()}`);
    const firstBody = (await first.json()) as { sessionId: string };

    const turn = await t.target.attach(firstBody.sessionId).watch().result();
    turn.expectOk();
    turn.event("turn.started", { count: 1 });
    turn.messageIncludes("CANARY_IDEM_OK");

    const second = await t.target.fetch("/eve/v1/session", {
      body: JSON.stringify({ message: "CANARY_IDEM_OK", operationId }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    if (!second.ok)
      throw new Error(`Retry create failed (${second.status}): ${await second.text()}`);
    const secondBody = (await second.json()) as { sessionId: string };
    await t.require(secondBody.sessionId, equals(firstBody.sessionId));
  },
});
