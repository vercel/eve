import { describe, expect, it } from "vitest";

import {
  createSummaryMessage,
  extractSummary,
  isSummaryMessage,
  mapToolResults,
  markSummaryMessage,
  splitHistory,
} from "#compaction/eve-message-history.js";
import type { EveModelMessage, EveToolResultPart } from "#shared/eve-message.js";

describe("eve-message-history helpers", () => {
  it("splits system, leading Anthropic opaque records, older, and recent along tool boundaries", () => {
    const system: EveModelMessage = { content: "System.", role: "system" };
    const anthropicOpaque: EveModelMessage = {
      content: [
        {
          kind: "anthropic.compaction",
          payload: {
            providerOptions: { anthropic: { signature: "sig_1", type: "compaction" } },
            text: "Compacted.",
            type: "text",
          },
          provider: "anthropic",
          type: "provider-opaque",
        },
      ],
      role: "assistant",
    };
    const oldUser: EveModelMessage = { content: "Old question.", kind: "user", role: "user" };
    const oldCall: EveModelMessage = {
      content: [{ callId: "c1", input: {}, toolName: "lookup", type: "tool-call" }],
      role: "assistant",
    };
    const oldResult: EveModelMessage = {
      content: [{ callId: "c1", output: "old output", toolName: "lookup", type: "tool-result" }],
      role: "tool",
    };
    const currentUser: EveModelMessage = {
      content: "Current question.",
      kind: "user",
      role: "user",
    };
    const continuation: EveModelMessage = {
      content: "Continue.",
      kind: "execution.continuation",
      role: "user",
    };

    const split = splitHistory(
      [system, anthropicOpaque, oldUser, oldCall, oldResult, currentUser, continuation],
      { keepRecentExchanges: 1 },
    );

    expect(split.system).toEqual([system]);
    expect(split.opaque).toEqual([anthropicOpaque]);
    expect(split.older).toEqual([oldUser, oldCall, oldResult]);
    expect(split.recent).toEqual([currentUser, continuation]);
  });

  it("does not anchor a marked summary or injected user message as the current turn", () => {
    const summary = markSummaryMessage<EveModelMessage>({
      content: "Prior summary.",
      role: "user",
    });
    const injected: EveModelMessage = {
      content: "Workspace snapshot.",
      kind: "environment",
      origin: "injected",
      role: "user",
    };
    const reply: EveModelMessage = { content: "Acknowledged.", role: "assistant" };

    const split = splitHistory([summary, injected, reply], { keepRecentExchanges: 1 });

    expect(split.older).toEqual([summary, injected]);
    expect(split.recent).toEqual([reply]);
  });

  it("maps client and provider-executed tool results with exchangesFromEnd while preserving opaque markers, untouched refs, and tool identity", () => {
    const opaqueMarker = {
      payload: { "eve.messageOptions": true, providerOptions: { openai: { store: false } } },
      provider: "openai",
      type: "provider-opaque" as const,
    };
    const untouchedUser: EveModelMessage = { content: "Run tools.", kind: "user", role: "user" };
    const firstExchange: EveModelMessage[] = [
      {
        content: [
          opaqueMarker,
          {
            callId: "p1",
            input: {},
            providerExecuted: true,
            toolName: "web_search",
            type: "tool-call",
          },
          {
            callId: "p1",
            output: "huge search output",
            toolName: "web_search",
            type: "tool-result",
          },
        ],
        role: "assistant",
      },
    ];
    const secondExchange: EveModelMessage[] = [
      {
        content: [{ callId: "c2", input: {}, toolName: "read", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          opaqueMarker,
          { callId: "c2", output: "recent file", toolName: "read", type: "tool-result" },
        ],
        role: "tool",
      },
    ];
    const history: EveModelMessage[] = [untouchedUser, ...firstExchange, ...secondExchange];
    const seen: Array<{
      readonly exchangesFromEnd: number;
      readonly role: string;
      readonly toolName: string;
    }> = [];

    const mapped = mapToolResults(history, ({ exchangesFromEnd, part, role, toolName }) => {
      seen.push({ exchangesFromEnd, role, toolName });
      if (exchangesFromEnd === 0) return undefined;
      return { ...part, output: "shortened" } satisfies EveToolResultPart;
    });

    expect(seen).toEqual([
      { exchangesFromEnd: 1, role: "assistant", toolName: "web_search" },
      { exchangesFromEnd: 0, role: "tool", toolName: "read" },
    ]);
    expect(mapped[0]).toBe(untouchedUser);
    expect(mapped[3]).toBe(secondExchange[1]);
    expect(mapped[1]).toEqual({
      content: [
        opaqueMarker,
        {
          callId: "p1",
          input: {},
          providerExecuted: true,
          toolName: "web_search",
          type: "tool-call",
        },
        {
          callId: "p1",
          output: "shortened",
          toolName: "web_search",
          type: "tool-result",
        },
      ],
      role: "assistant",
    });

    expect(() => mapToolResults(history, ({ part }) => ({ ...part, callId: "wrong-id" }))).toThrow(
      "cannot change tool result identity",
    );
  });

  it("creates, detects, and extracts summary messages", () => {
    const first = createSummaryMessage("First summary.");
    const second = markSummaryMessage<EveModelMessage>({
      content: "Latest summary.",
      role: "assistant",
    });
    const user: EveModelMessage = { content: "Next.", kind: "user", role: "user" };

    expect(isSummaryMessage(first)).toBe(true);
    expect(isSummaryMessage(second)).toBe(true);
    expect(isSummaryMessage(user)).toBe(false);
    expect(extractSummary([first, user, second])).toEqual({
      messages: [user],
      summary: second,
      summaryIndex: 2,
    });
  });
});
