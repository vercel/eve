import { describe, expect, it } from "vitest";

import type { EveMessage, EveToolResultPart } from "#shared/eve-message.js";
import {
  createSummaryMessage,
  extractSummary,
  isSummaryMessage,
  mapToolResults,
  markSummaryMessage,
  splitHistory,
} from "./eve-message-history.js";

const ask = (text: string): EveMessage => ({ content: text, kind: "user", role: "user" });

function toolExchange(callId: string, output = "ok"): EveMessage[] {
  return [
    {
      content: [{ callId, input: {}, toolName: "grep", type: "tool-call" }],
      role: "assistant",
    },
    {
      content: [{ callId, output, toolName: "grep", type: "tool-result" }],
      role: "tool",
    },
  ];
}

const answer: EveMessage = { content: [{ text: "Done.", type: "text" }], role: "assistant" };

describe("splitHistory", () => {
  it("keeps the history in order across its four parts", () => {
    const record: EveMessage = {
      content: [
        {
          kind: "openai.compaction",
          payload: { type: "custom", kind: "openai.compaction" },
          provider: "openai",
          type: "provider-opaque",
        },
      ],
      role: "assistant",
    };
    const history = [
      { content: "Be brief.", role: "system" } as EveMessage,
      record,
      ask("Old question"),
      answer,
      ask("Now"),
    ];

    const split = splitHistory(history, { keepRecentExchanges: 1 });

    expect([...split.system, ...split.opaque, ...split.older, ...split.recent]).toEqual(history);
    expect(split.system).toEqual([history[0]]);
    expect(split.opaque).toEqual([record]);
    expect(split.recent).toEqual([ask("Now")]);
    expect(split.older).toEqual([ask("Old question"), answer]);
  });

  it("keeps the current turn's tool exchange whole in the recent part", () => {
    const history = [ask("Old"), answer, ask("Run it"), ...toolExchange("call-1")];
    const { older, recent } = splitHistory(history);

    expect(older).toEqual([ask("Old"), answer]);
    expect(recent).toEqual([ask("Run it"), ...toolExchange("call-1")]);
  });

  it("bounds the recent part by tokens without splitting a tool exchange", () => {
    const history = [ask("Old"), answer, ...toolExchange("call-1", "x".repeat(4_000)), ask("Now")];

    const { older, recent } = splitHistory(history, {
      keepCurrentTurn: false,
      maxRecentTokens: 100,
    });

    expect(recent).toEqual([ask("Now")]);
    expect(older).toEqual([ask("Old"), answer, ...toolExchange("call-1", "x".repeat(4_000))]);
  });

  it("does not let a framework user message start the current turn", () => {
    const continuation: EveMessage = {
      content: "Continue.",
      kind: "execution.continuation",
      role: "user",
    };
    const history = [ask("Old"), answer, ask("Do it"), continuation];
    const { older, recent } = splitHistory(history);

    expect(older).toEqual([ask("Old"), answer]);
    expect(recent).toEqual([ask("Do it"), continuation]);
  });
});

describe("mapToolResults", () => {
  it("rewrites every tool result, client and provider-executed alike", () => {
    const providerResult: EveMessage = {
      content: [{ callId: "search-1", output: "web", toolName: "web_search", type: "tool-result" }],
      role: "assistant",
    };
    const history = [...toolExchange("call-1"), providerResult];

    const mapped = mapToolResults(history, ({ part }) => ({
      ...part,
      output: "short",
    }));

    expect(mapped[1]).toMatchObject({ content: [{ output: "short" }] });
    expect(mapped[2]).toMatchObject({ content: [{ output: "short" }] });
  });

  it("rewrites older results and leaves the latest one untouched", () => {
    const history = [...toolExchange("call-1"), ...toolExchange("call-2")];

    const mapped = mapToolResults(history, ({ exchangesFromEnd, part }) =>
      exchangesFromEnd === 0 ? undefined : { ...part, output: "old" },
    );

    expect(mapped[1]).toMatchObject({ content: [{ output: "old" }] });
    expect(mapped[3]).toEqual(history[3]);
  });

  it("counts exchanges from the end and tells the callback where the result sits", () => {
    const history = [...toolExchange("call-1"), ...toolExchange("call-2")];
    const seen: { readonly callId: string; readonly exchangesFromEnd: number }[] = [];

    mapToolResults(history, (context) => {
      seen.push({ callId: context.part.callId, exchangesFromEnd: context.exchangesFromEnd });
      return undefined;
    });

    expect(seen).toEqual([
      { callId: "call-1", exchangesFromEnd: 1 },
      { callId: "call-2", exchangesFromEnd: 0 },
    ]);
  });

  it("keeps a result's error flag and a rewritten structured output", () => {
    const history: EveMessage[] = [
      {
        content: [
          {
            callId: "call-1",
            isError: true,
            output: { code: 1 },
            outputKind: "json",
            toolName: "grep",
            type: "tool-result",
          } satisfies EveToolResultPart,
        ],
        role: "tool",
      },
    ];

    const [mapped] = mapToolResults(history, ({ part }) => ({ ...part, output: 2 }));

    expect(mapped).toMatchObject({
      content: [{ isError: true, output: 2, type: "tool-result" }],
    });
  });
});

describe("summary messages", () => {
  it("creates a kind-bearing user summary that is marked as one", () => {
    const summary = createSummaryMessage("Alice got her report.");

    expect(summary).toEqual({
      content: "Alice got her report.",
      kind: "context.compaction",
      role: "user",
      summary: true,
    });
    expect(isSummaryMessage(summary)).toBe(true);
  });

  it("marks any message without losing its role, kind, or content", () => {
    const marked = markSummaryMessage(answer);

    expect(marked).toEqual({ ...answer, summary: true });
    expect(isSummaryMessage(answer)).toBe(false);
  });

  it("extracts the last summary and leaves the rest in order", () => {
    const first = createSummaryMessage("First.");
    const last = createSummaryMessage("Last.");
    const history = [first, ask("Old"), last, ask("Now")];

    const extracted = extractSummary(history);

    expect(extracted.summary).toEqual(last);
    expect(extracted.summaryIndex).toBe(2);
    expect(extracted.messages).toEqual([ask("Old"), ask("Now")]);
    expect(extractSummary([ask("Old")])).toEqual({
      messages: [ask("Old")],
      summary: undefined,
      summaryIndex: -1,
    });
  });
});
