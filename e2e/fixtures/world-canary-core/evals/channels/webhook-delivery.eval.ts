import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

export default defineEval({
  description: "Custom webhook channel delivers and deduplicates by idempotency key.",
  async test(t) {
    const threadId = crypto.randomUUID();
    const idempotencyKey = `wh-${crypto.randomUUID()}`;
    const post = async () => {
      const res = await t.target.fetch("/webhook", {
        body: JSON.stringify({ idempotencyKey, message: "CANARY_WEBHOOK_PING", threadId }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      return (await res.json()) as { deliveryId: string; sessionId: string };
    };
    const first = await post();
    const second = await post();
    await t.require(second.sessionId, equals(first.sessionId));
    const turn = await t.target.attach(first.sessionId).watch().result();
    turn.expectOk();
    turn.event("turn.started", { count: 1 });
    turn.messageIncludes("CANARY_WEBHOOK_PING");
  },
});
