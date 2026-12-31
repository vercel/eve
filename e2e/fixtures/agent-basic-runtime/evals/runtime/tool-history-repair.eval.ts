import assert from "node:assert/strict";
import { defineEval } from "eve/evals";
import type { AuditedModelCall, AuditedSessionCalls } from "../../agent/lib/request-audit";

interface FollowupModelReport {
  readonly roles: readonly string[];
  readonly toolResults: readonly {
    readonly id: string;
    readonly name: string;
    readonly output: unknown;
    readonly isError: boolean;
  }[];
  readonly userMessages: readonly string[];
}

function parseReport(reply: string | undefined): FollowupModelReport {
  assert(reply !== undefined && reply.length > 0, "expected follow-up turn to produce a reply");
  return JSON.parse(reply) as FollowupModelReport;
}

async function fetchTurnCalls(
  fetchTarget: (path: string, init?: RequestInit) => Promise<Response>,
  sessionId: string,
  signal: AbortSignal,
): Promise<readonly AuditedModelCall[]> {
  const response = await fetchTarget(`/request-audit?sessionId=${encodeURIComponent(sessionId)}`, {
    signal,
  });
  assert.equal(response.ok, true, `request-audit route failed (${response.status})`);
  const { calls } = (await response.json()) as AuditedSessionCalls;
  return calls.filter((call) => call.purpose === "turn");
}

export default defineEval({
  description:
    "Durable session replay repairs misplaced local tool results across consecutive follow-up turns while leaving ambiguous tool-name mismatches untouched.",
  async test(t) {
    // 1. Parallel late local tool result separated by an intervening user message:
    //    assistant(callA, callB), tool(callA), ..., user(context), ..., tool(callB)
    const parallelSession = await t.session();
    (
      await parallelSession.send("[repair:parallel-1] Alice checks inspect_trace step one.")
    ).expectOk();
    (
      await parallelSession.send(
        "[repair:parallel-2] Bob adds intervening context while inspect_trace step two finishes.",
      )
    ).expectOk();

    const parallelFollowup1 = await parallelSession.send(
      "[repair:followup-1] Alice asks for a summary of both saved tool outputs.",
    );
    parallelFollowup1.expectOk();
    parallelFollowup1.usedNoTools();

    const parallelFollowup2 = await parallelSession.send(
      "[repair:followup-2] Bob confirms the repaired history stays clean on a second wake.",
    );
    parallelFollowup2.expectOk();
    parallelFollowup2.usedNoTools();

    for (const [label, turn] of [
      ["parallel follow-up #1", parallelFollowup1],
      ["parallel follow-up #2", parallelFollowup2],
    ] as const) {
      const report = parseReport(turn.reply);
      assert.deepEqual(
        report.toolResults,
        [
          {
            id: "repair-call-a",
            name: "inspect_trace",
            output: { marker: "PARALLEL_OUTPUT_A" },
            isError: false,
          },
          {
            id: "repair-call-b",
            name: "inspect_trace",
            output: { marker: "PARALLEL_OUTPUT_B" },
            isError: false,
          },
        ],
        `${label}: mock model should receive both original tool outputs once each`,
      );
      assert(
        report.userMessages.some((text) => text.includes("Bob adds intervening context")),
        `${label}: intervening user context should be preserved`,
      );
    }

    const parallelCalls = await fetchTurnCalls(
      (path, init) => t.target.fetch(path, init),
      parallelSession.id,
      t.abortSignal,
    );
    const parallelSecondFollowupCall = parallelCalls.at(-1);
    assert(parallelSecondFollowupCall !== undefined, "expected audited parallel follow-up call");
    const callIdx = parallelSecondFollowupCall.messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls?.some((call) => call.callId === "repair-call-a") &&
        message.toolCalls?.some((call) => call.callId === "repair-call-b"),
    );
    assert(callIdx >= 0, "expected assistant message with both parallel tool calls");
    assert.deepEqual(
      parallelSecondFollowupCall.messages[callIdx + 1]?.toolResults?.map((part) => ({
        callId: part.callId,
        toolName: part.toolName,
        output: part.output,
      })),
      [
        {
          callId: "repair-call-a",
          toolName: "inspect_trace",
          output: { marker: "PARALLEL_OUTPUT_A" },
        },
        {
          callId: "repair-call-b",
          toolName: "inspect_trace",
          output: { marker: "PARALLEL_OUTPUT_B" },
        },
      ],
      "both original outputs should sit in the call's tool block immediately after the assistant call",
    );
    const interveningIdx = parallelSecondFollowupCall.messages.findIndex(
      (message) => message.role === "user" && message.text.includes("Bob adds intervening context"),
    );
    assert(
      interveningIdx > callIdx + 1,
      "intervening user context should follow the repaired tool block",
    );
    assert.equal(
      parallelSecondFollowupCall.messages
        .slice(interveningIdx)
        .some((message) => message.role === "tool"),
      false,
      "the emptied late tool block after the intervening user message should be removed",
    );

    // 2. Local inline tool result inside an assistant message:
    //    assistant(callInline, resInline), user(context)
    const inlineSession = await t.session();
    (
      await inlineSession.send("[repair:inline-1] Alice starts an inline-result replay check.")
    ).expectOk();
    (
      await inlineSession.send(
        "[repair:inline-2] Bob adds intervening context after the inline result.",
      )
    ).expectOk();

    const inlineFollowup1 = await inlineSession.send(
      "[repair:followup-1] Alice asks for the saved inline tool output.",
    );
    inlineFollowup1.expectOk();
    inlineFollowup1.usedNoTools();

    const inlineFollowup2 = await inlineSession.send(
      "[repair:followup-2] Bob confirms the repaired inline history on a second wake.",
    );
    inlineFollowup2.expectOk();
    inlineFollowup2.usedNoTools();

    for (const [label, turn] of [
      ["inline follow-up #1", inlineFollowup1],
      ["inline follow-up #2", inlineFollowup2],
    ] as const) {
      const report = parseReport(turn.reply);
      assert.deepEqual(
        report.toolResults,
        [
          {
            id: "repair-inline-a",
            name: "inspect_trace",
            output: { marker: "INLINE_OUTPUT_A" },
            isError: false,
          },
        ],
        `${label}: mock model should receive the original inline tool output once`,
      );
      assert(
        report.userMessages.some((text) =>
          text.includes("Bob adds intervening context after the inline result"),
        ),
        `${label}: intervening user context should be preserved`,
      );
    }

    const inlineCalls = await fetchTurnCalls(
      (path, init) => t.target.fetch(path, init),
      inlineSession.id,
      t.abortSignal,
    );
    const inlineSecondFollowupCall = inlineCalls.at(-1);
    assert(inlineSecondFollowupCall !== undefined, "expected audited inline follow-up call");
    const inlineCallIdx = inlineSecondFollowupCall.messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls?.some((call) => call.callId === "repair-inline-a"),
    );
    assert(inlineCallIdx >= 0, "expected assistant message with the local inline tool call");
    assert.equal(
      inlineSecondFollowupCall.messages[inlineCallIdx]?.toolResults,
      undefined,
      "the inline tool-result should be moved out of the assistant message",
    );
    assert.deepEqual(
      inlineSecondFollowupCall.messages[inlineCallIdx + 1]?.toolResults?.map((part) => ({
        callId: part.callId,
        toolName: part.toolName,
        output: part.output,
      })),
      [
        {
          callId: "repair-inline-a",
          toolName: "inspect_trace",
          output: { marker: "INLINE_OUTPUT_A" },
        },
      ],
      "the moved inline tool-result should sit in the tool block immediately after the assistant call",
    );

    // 3. Protected ambiguous history (mismatched toolName):
    //    assistant(call[inspect_trace]), user(context), ..., tool(res[other_tool])
    //    must never be mis-paired or replaced with a fabricated fallback result.
    const mismatchSession = await t.session();
    (
      await mismatchSession.send(
        "[repair:mismatch-1] Alice starts a tool-name mismatch guard check.",
      )
    ).expectOk();
    (
      await mismatchSession.send(
        "[repair:mismatch-2] Bob adds intervening context before inspect_trace finishes.",
      )
    ).expectOk();

    const mismatchFollowup = await mismatchSession.send(
      "[repair:followup-1] Alice attempts a follow-up on mismatched tool history.",
    );
    mismatchFollowup.event("turn.settled", { count: 1, data: { outcome: "failed" } });
    assert.equal(
      mismatchFollowup.error?.code,
      "MODEL_CALL_FAILED",
      "mismatched tool history should fail cleanly at model dispatch instead of mis-pairing",
    );
    mismatchFollowup.usedNoTools();

    const mismatchCalls = await fetchTurnCalls(
      (path, init) => t.target.fetch(path, init),
      mismatchSession.id,
      t.abortSignal,
    );
    const mismatchFollowupCall = mismatchCalls.at(-1);
    assert(mismatchFollowupCall !== undefined, "expected audited mismatch follow-up call");
    const mismatchCallIdx = mismatchFollowupCall.messages.findIndex(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls?.some((call) => call.callId === "repair-mismatch-a"),
    );
    assert(mismatchCallIdx >= 0, "expected assistant call in mismatched history");
    assert.equal(
      mismatchFollowupCall.messages[mismatchCallIdx + 1]?.role,
      "user",
      "mismatched tool result must not be mis-paired or replaced with a fabricated tool block",
    );
    const untouchedLateTool = mismatchFollowupCall.messages.find(
      (message) =>
        message.role === "tool" &&
        message.toolResults?.some(
          (part) => part.callId === "repair-mismatch-a" && part.toolName === "other_tool",
        ),
    );
    assert(
      untouchedLateTool !== undefined,
      "protected mismatched tool result should remain untouched in history",
    );
  },
});
