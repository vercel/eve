import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

export default defineEval({
  description:
    "Custom channel compact and /new reset retire the old session and start a fresh one.",
  async test(t) {
    const threadId = crypto.randomUUID();
    const post = async (path: string, body: unknown) => {
      const res = await t.target.fetch(path, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      return (await res.json()) as Record<string, unknown>;
    };

    const initial = await post(`/threads/${threadId}/messages`, { message: "CANARY_THREAD_1" });
    const sessionId = String(initial.sessionId);
    const firstTurn = await t.target.attach(sessionId).watch().result();
    firstTurn.expectOk();

    const liveCompact = t.target
      .attach(sessionId, { startIndex: firstTurn.session.state!.streamIndex })
      .watch({ until: (event) => event.type === "context.settled" });
    await post(`/threads/${threadId}/compact`, {});
    const compacted = await liveCompact.result();
    compacted.event("context.settled", {
      count: 1,
      data: { kind: "compaction", outcome: "completed" },
    });

    await post(`/threads/${threadId}/new`, {});
    const owner = await post(`/threads/${threadId}/owner`, {});
    await t.require(owner.sessionId, equals(null));

    const replacement = await post(`/threads/${threadId}/messages`, {
      message: "CANARY_THREAD_2",
    });
    await t.require(replacement.sessionId !== sessionId, equals(true));
    const secondTurn = await t.target.attach(String(replacement.sessionId)).watch().result();
    secondTurn.expectOk();
    secondTurn.messageIncludes("CANARY_THREAD_2");
  },
});
