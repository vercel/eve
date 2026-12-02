import { describe, expect, it } from "vitest";

import type { CallRecord } from "#definitions/definition.js";
import { announce } from "#definitions/messages.js";
import type { Announcement } from "#harness/announcements.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  createUserMessage,
  type HarnessModelMessage,
  type UserModelMessage,
} from "#harness/messages.js";
import { projectPrompt, type Prompt } from "./prompt.js";

function input(content: string, turnId: string): UserModelMessage {
  return anchorToTurn(createUserMessage("user", content), turnId);
}

function said(content: string): HarnessModelMessage {
  return { content, role: "assistant" };
}

const texts = (messages: readonly HarnessModelMessage[]) => messages.map(({ content }) => content);

const announcements: Record<string, Announcement> = {
  policy: { kind: "context.instruction", render: () => "Answer in one sentence.", value: "v1" },
};

function call(
  draft: CallRecord,
  turn: readonly UserModelMessage[],
  clientContext: Prompt["clientContext"],
) {
  const record = announce(draft, new Set(turn), announcements);
  return { record, view: projectPrompt({ clientContext, messages: [...record.record] }) };
}

describe("client context", () => {
  it("sits after all durable messages, so later steps and turns keep the durable prefix cached", () => {
    const earlier = [input("Earlier.", "turn_0"), said("Sure.")];
    const hello = input("Hello.", "turn_1");
    const clientContext = {
      messages: ["Client page: /settings"],
      turnId: "turn_1",
    };
    const first = call({ historyState: {}, record: [...earlier, hello] }, [hello], clientContext);
    const toolCall: HarnessModelMessage = {
      content: [{ input: {}, toolCallId: "call_1", toolName: "lookup", type: "tool-call" }],
      role: "assistant",
    };
    const toolResult: HarnessModelMessage = {
      content: [
        {
          output: { type: "text", value: "found" },
          toolCallId: "call_1",
          toolName: "lookup",
          type: "tool-result",
        },
      ],
      role: "tool",
    };
    const second = call(
      { ...first.record, record: [...first.record.record, toolCall, toolResult] },
      [],
      clientContext,
    );
    const thanks = input("Thanks.", "turn_2");
    const next = call(
      { ...second.record, record: [...second.record.record, said("Done."), thanks] },
      [thanks],
      undefined,
    );

    expect(texts(first.view)).toEqual([
      "Earlier.",
      "Sure.",
      "Answer in one sentence.",
      "Hello.",
      "Client page: /settings",
    ]);
    expect(second.view.slice(0, 4)).toEqual(first.view.slice(0, 4));
    expect(texts(second.view.slice(4))).toEqual([
      toolCall.content,
      toolResult.content,
      "Client page: /settings",
    ]);
    expect(next.view.slice(0, 6)).toEqual(second.view.slice(0, 6));
  });

  it("sits after a compaction checkpoint and continuation", () => {
    const compacted: HarnessModelMessage[] = [
      createFrameworkUserMessage("context.compaction", "Summary of our conversation so far:"),
      said("Alice asked about settings."),
      createFrameworkUserMessage("execution.continuation", "Continue."),
    ];

    const view = projectPrompt({
      clientContext: { messages: ["Client page: /settings"], turnId: "turn_1" },
      messages: compacted,
    });

    expect(texts(view)).toEqual([
      "Summary of our conversation so far:",
      "Alice asked about settings.",
      "Continue.",
      "Client page: /settings",
    ]);
  });

  it("keeps turn 1's durable prompt prefix identical at the start of turn 2", () => {
    const firstQuestion = input("First question.", "turn_1");
    const turn1 = projectPrompt({
      clientContext: {
        messages: ["Client page: /dashboard"],
        turnId: "turn_1",
      },
      messages: [firstQuestion],
    });
    const secondQuestion = input("Second question.", "turn_2");
    const turn2 = projectPrompt({
      clientContext: {
        messages: ["Client page: /billing"],
        turnId: "turn_2",
      },
      messages: [firstQuestion, said("First answer."), secondQuestion],
    });

    expect(texts(turn1)).toEqual(["First question.", "Client page: /dashboard"]);
    expect(texts(turn2).slice(0, 1)).toEqual(texts(turn1).slice(0, 1));
    expect(texts(turn2)).toEqual([
      "First question.",
      "First answer.",
      "Second question.",
      "Client page: /billing",
    ]);
  });

  it("does not trail a local tool result while a provider-executed tool result is awaited", () => {
    const awaiting: HarnessModelMessage[] = [
      input("Search tools.", "turn_1"),
      {
        content: [
          { input: {}, toolCallId: "local_1", toolName: "bash", type: "tool-call" },
          {
            input: { query: "weather" },
            providerExecuted: true,
            toolCallId: "srv_1",
            toolName: "tool_search",
            type: "tool-call",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            output: { type: "text", value: "ok" },
            toolCallId: "local_1",
            toolName: "bash",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];

    const view = projectPrompt({
      clientContext: { messages: ["Client page: /settings"], turnId: "turn_1" },
      messages: awaiting,
    });

    expect(view).toEqual(awaiting);
  });
});
