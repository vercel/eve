import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import { satisfies } from "eve/evals/expect";
import type { AuditedModelCall, AuditedSessionCalls } from "../../agent/lib/request-audit";

const FIRST_CLIENT_CONTEXT_TOKEN = "clientctx-first-W7R2";
const SECOND_CLIENT_CONTEXT_TOKEN = "clientctx-second-P9K4";

function messageTextOf(call: AuditedModelCall): string {
  return call.messages.map((message) => message.text).join("\n");
}

/**
 * Core session-route runtime behavior: per-turn client context delivery.
 *
 * Verifies turn-local omission directly on the outbound model messages rather
 * than asking a reasoning model to self-report what it sees (replayed encrypted
 * thought signatures can otherwise recall an earlier turn's token even when the
 * wire messages omit it), while still exercising the real provider turn and
 * verifying the model receives the fresh token and durable session history.
 */
export default defineEval({
  tags: ["real-model"],
  description: "Session runtime smoke: client context stays turn-local.",

  async test(t) {
    const first = await t.send('Acknowledge this context with exactly "READY".', {
      clientContext: [`The client context token is ${FIRST_CLIENT_CONTEXT_TOKEN}.`],
    });
    const session = first.session;
    first.expectOk();
    first.messageIncludes("READY");

    const second = await session.send(
      "Reply with the current client context token from this turn, and nothing else.",
      {
        clientContext: [`The client context token is ${SECOND_CLIENT_CONTEXT_TOKEN}.`],
      },
    );

    t.succeeded();
    second.expectOk();
    second.messageIncludes(SECOND_CLIENT_CONTEXT_TOKEN);

    const auditResponse = await t.target.fetch(
      `/request-audit?sessionId=${encodeURIComponent(session.id)}`,
      { signal: t.abortSignal },
    );
    assert.equal(auditResponse.ok, true, `request-audit route failed (${auditResponse.status})`);
    const { calls } = (await auditResponse.json()) as AuditedSessionCalls;
    const turnCalls = calls.filter((call) => call.purpose === "turn");
    assert(
      turnCalls.length >= 2,
      `expected at least 2 outbound model calls, saw ${turnCalls.length}`,
    );

    const firstCallText = messageTextOf(turnCalls[0]!);
    const secondCall = turnCalls.at(-1)!;
    const secondCallText = messageTextOf(secondCall);

    await t.require(
      firstCallText,
      satisfies<string>(
        (text) =>
          text.includes(FIRST_CLIENT_CONTEXT_TOKEN) && !text.includes(SECOND_CLIENT_CONTEXT_TOKEN),
        "turn 1 outbound model input contains only the first client context token",
      ),
    );
    await t.require(
      secondCallText,
      satisfies<string>(
        (text) => text.includes(SECOND_CLIENT_CONTEXT_TOKEN),
        "turn 2 outbound model input contains the fresh client context token",
      ),
    );
    await t.require(
      secondCallText,
      satisfies<string>(
        (text) => !text.includes(FIRST_CLIENT_CONTEXT_TOKEN),
        "turn 2 outbound model input omits the first turn's ephemeral client context token",
      ),
    );
    await t.require(
      secondCall.messages,
      satisfies<AuditedModelCall["messages"]>(
        (messages) =>
          messages.some(
            (message) => message.role === "assistant" && message.text.includes("READY"),
          ),
        "turn 2 outbound model input retains durable turn 1 session history",
      ),
    );
  },
});
