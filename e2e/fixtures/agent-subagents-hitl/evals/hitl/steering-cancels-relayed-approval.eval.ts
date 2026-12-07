import { defineEval } from "eve/evals";

import { next, waitForRelayed } from "./helpers";

/**
 * Alice asks for a stock quote from a subagent whose tool requires approval,
 * then changes her mind and sends an unrelated message instead of answering.
 * The waiting subagent stops, its approval withdraws as superseded-by-message,
 * the turn settles cleanly, and her next message starts a fresh turn.
 */
export default defineEval({
  description:
    "A non-matching follow-up message stops a subagent waiting on an approval and settles the turn.",
  tags: ["hitl", "relayed", "session-inbox"],
  timeoutMs: 90_000,
  async test(t) {
    const started = await t.send(
      `Call the stock-price subagent exactly once with message 'Call the get_stock_price tool exactly once with ticker "GOOG". After it returns, do not call any tool again; return the result.'. After that single subagent call finishes, do not call any subagent or tool again; include the exact stock price in your final reply.`,
    );
    const { request, session } = await waitForRelayed(t, started.session, "get_stock_price");

    const following = next(t, session);
    await session.send("Actually skip the stock check and just say hello.");
    const settled = await following;
    settled.event("interaction.settled", {
      count: 1,
      data: {
        interactionId: request.interactionId,
        outcome: "withdrawn",
        reason: "superseded-by-message",
      },
    });
    settled.event("task.ended", {
      count: 1,
      data: { outcome: "cancelled", reason: "superseded-by-message" },
    });
    settled.event("turn.settled", { count: 1, data: { outcome: "completed" } });
    if (
      settled.session.pendingInteractions.some(
        (pending) => pending.interactionId === request.interactionId,
      )
    ) {
      throw new Error("The superseded subagent approval is still open on the parent.");
    }

    const second = await settled.session.send("What day comes after Monday?");
    second.expectOk();
    second.event("turn.settled", { count: 1, data: { outcome: "completed" } });
  },
});
