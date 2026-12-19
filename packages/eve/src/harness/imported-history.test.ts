import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { expect, it } from "vitest";

import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { toImportedHistoryMessages } from "#internal/session-history.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { filterEventsByType } from "#testing/events.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { eachEvent, withPublished } from "#testing/session-machine.js";

function delivered(
  session: HarnessSession,
  deliveryId: string,
  input: { readonly message: string; readonly history: readonly SessionHistoryMessage[] },
  extra: Omit<HarnessStepInput, "message" | "history" | "deliveries"> = {},
): [HarnessSession, HarnessStepInput] {
  return [
    withPublished(session, [{ data: { deliveryId }, type: "delivery.admitted" }]),
    {
      ...extra,
      deliveries: [
        {
          deliveryId,
          history: toImportedHistoryMessages(input.history),
          parts: [{ kind: "text", text: input.message }],
        },
      ],
      history: input.history,
      message: input.message,
    },
  ];
}

const prompted = (call: LanguageModelV4CallOptions | undefined) =>
  (call?.prompt ?? []).flatMap((message) =>
    message.role === "system"
      ? []
      : [
          `${message.role}: ${message.content
            .map((part) => ("text" in part ? part.text : part.type))
            .join("")}`,
        ],
  );

function setup(sessionId: string) {
  const llm = createScriptedModel(["ok"]);
  const events: SessionEvent[] = [];
  const harness = createBareStepRunner({
    agent: { model: { id: "m" } },
    handleEvent: eachEvent(async (event) => void events.push(event)),
    resolveModel: async () => llm.model,
    tools: new Map(),
  });
  const session: HarnessSession = {
    compaction: {},
    continuationToken: `http:${sessionId}`,
    history: [],
    sessionId,
  };
  return { calls: llm.calls, events, harness, session };
}

it("reads imported history before each turn's context and message, and records it consumed", async () => {
  const { calls, events, harness, session } = setup("history");
  const earlier: readonly SessionHistoryMessage[] = [
    { id: "m1", role: "user", text: "What is the code word?" },
    { role: "assistant", text: "It is heron." },
  ];
  const first = await harness(
    ...delivered(
      session,
      "d_0",
      { history: earlier, message: "Repeat it." },
      { context: ["Current context"] },
    ),
  );
  const later: readonly SessionHistoryMessage[] = [
    { role: "user", text: "Bob: it changed to egret." },
  ];
  await harness(...delivered(first.session, "d_1", { history: later, message: "And now?" }));

  expect(prompted(calls[0])).toEqual([
    "user: What is the code word?",
    "assistant: It is heron.",
    "user: Current context",
    "user: Repeat it.",
  ]);
  expect(prompted(calls[1]).slice(-3)).toEqual([
    "assistant: ok",
    "user: Bob: it changed to egret.",
    "user: And now?",
  ]);
  expect(
    filterEventsByType(events, "delivery.consumed").map((e) => [
      e.data.deliveryId,
      e.data.turnId,
      e.data.history,
    ]),
  ).toEqual([
    ["d_0", "turn_0", earlier],
    ["d_1", "turn_1", later],
  ]);
});

it("lowers narration, parallel tool calls, errors, and tool-only steps without running them", async () => {
  const { calls, events, harness, session } = setup("history-parts");
  const earlier: readonly SessionHistoryMessage[] = [
    { role: "user", text: "Is ticket T-1 open?" },
    {
      parts: [
        { text: "Checking T-1 and its notes.", type: "text" },
        { input: { id: "T-1" }, name: "lookup_ticket", output: { status: "open" }, type: "tool" },
        { error: "Timed out", name: "list_notes", type: "tool" },
        { text: "T-1 is open, but its notes did not load.", type: "text" },
      ],
      role: "assistant",
    },
  ];
  const first = await harness(
    ...delivered(session, "d_0", { history: earlier, message: "Thanks, Alice here." }),
  );
  const later: readonly SessionHistoryMessage[] = [
    {
      parts: [{ input: { id: "T-1" }, name: "reopen_ticket", output: "ok", type: "tool" }],
      role: "assistant",
    },
  ];
  await harness(...delivered(first.session, "d_1", { history: later, message: "And now?" }));

  const firstPrompt = (calls[0]?.prompt ?? []).filter(({ role }) => role !== "system");
  expect(firstPrompt.map(({ role }) => role)).toEqual([
    "user",
    "assistant",
    "tool",
    "assistant",
    "user",
  ]);
  expect(firstPrompt[1]?.content).toEqual([
    { text: "Checking T-1 and its notes.", type: "text" },
    expect.objectContaining({
      input: { id: "T-1" },
      toolCallId: "imported_0",
      toolName: "lookup_ticket",
      type: "tool-call",
    }),
    expect.objectContaining({
      input: {},
      toolCallId: "imported_1",
      toolName: "list_notes",
      type: "tool-call",
    }),
  ]);
  expect(firstPrompt[2]?.content).toEqual([
    expect.objectContaining({
      output: { type: "json", value: { status: "open" } },
      toolCallId: "imported_0",
      type: "tool-result",
    }),
    expect.objectContaining({
      output: { type: "error-text", value: "Timed out" },
      toolCallId: "imported_1",
      type: "tool-result",
    }),
  ]);
  expect(prompted(calls[0]).slice(-2)).toEqual([
    "assistant: T-1 is open, but its notes did not load.",
    "user: Thanks, Alice here.",
  ]);

  const laterTail = (calls[1]?.prompt ?? []).slice(-3);
  expect(laterTail.map(({ role }) => role)).toEqual(["assistant", "tool", "user"]);
  expect(laterTail[0]?.content).toEqual([
    expect.objectContaining({
      input: { id: "T-1" },
      toolCallId: "imported_2",
      toolName: "reopen_ticket",
      type: "tool-call",
    }),
  ]);
  expect(laterTail[1]?.content).toEqual([
    expect.objectContaining({
      output: { type: "text", value: "ok" },
      toolCallId: "imported_2",
      type: "tool-result",
    }),
  ]);
  expect(events.filter(({ type }) => type.startsWith("call."))).toEqual([]);
});
