import { isSummaryMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

import { createFrameworkUserMessage } from "#harness/messages.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessCompactContext,
  HarnessCompactionCallRequest,
} from "#shared/harness-definition.js";

import {
  COMPACTION_PROMPT_ENVELOPE,
  COMPACTION_PROMPT_OVERHEAD_TOKENS,
} from "./checkpoint-prompt.js";
import { checkpointHead, extractPreviousCheckpoint } from "./default-engine.js";
import { textCompaction, type TextCompactionOptions } from "./text.js";

const runText = (options?: TextCompactionOptions) => {
  const harness = textCompaction(options);
  return (ctx: HarnessCompactContext) => harness.layers[0]!.compact!(ctx, async () => undefined);
};

const eveCheckpointHead = (summary: string): EveModelMessage[] =>
  fromAiSdkMessages(checkpointHead(summary));

const user = (text: string): EveModelMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): EveModelMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const toolTurn = (id: string): EveModelMessage[] => [
  {
    content: [{ callId: id, input: {}, toolName: "lookup", type: "tool-call" }],
    role: "assistant",
  },
  {
    content: [
      {
        callId: id,
        output: `result ${id}`,
        toolName: "lookup",
        type: "tool-result",
      },
    ],
    role: "tool",
  },
];
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

type Kind = "automatic" | "manual" | "overflow";

function context(
  kind: Kind,
  recompacting = false,
  tokens = 100_000,
  window: { readonly contextWindowTokens: number; readonly fixedTokens: number } = {
    contextWindowTokens: 100_000,
    fixedTokens: 0,
  },
) {
  const requests: HarnessCompactionCallRequest[] = [];
  const call = vi.fn(async (request: HarnessCompactionCallRequest) => {
    requests.push(request);
    return { finishReason: "stop", messages: [answer("SUMMARY")], text: "SUMMARY" };
  });
  const ctx: HarnessCompactContext = {
    abortSignal: new AbortController().signal,
    call,
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => estimateTokens(toAiSdkMessages(messages)),
    fixedTokens: window.fixedTokens,
    getHistory: async () => [],
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: {
      contextWindowTokens: window.contextWindowTokens,
      id: "gpt-5",
      provider: "openai.responses",
    },
    now: new Date(0),
    overflow: kind === "overflow",
    requested: kind === "manual",
    session: { id: "session" } as never,
    tokens,
    tuning: { estimateRatio: 1, recompacting, summaryRatio: 1 },
    turn: null,
    view: {} as never,
  };
  return { call, ctx, requests };
}

const withHistory = (
  ctx: HarnessCompactContext,
  history: readonly EveModelMessage[],
): HarnessCompactContext => ({ ...ctx, getHistory: async () => history });

const compact = async (history: readonly EveModelMessage[], ctx: HarnessCompactContext) => [
  ...(await runText()(withHistory(ctx, history)))!,
];

describe("textCompaction()", () => {
  it("summarizes through ctx.call() and keeps the checkpoint head first", async () => {
    const { ctx, requests } = context("automatic");

    const kept = await compact(
      [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")],
      ctx,
    );

    expect(requests).toHaveLength(1);
    expect(kept.slice(0, 1)).toEqual(eveCheckpointHead("SUMMARY"));
    expect(kept.at(-1)).toEqual(user("Now."));
  });

  it.each([
    { finishReason: "length", hint: /used its whole output token budget/ },
    { finishReason: "stop", hint: /\(finish reason: stop\)\.$/ },
  ])("names the finish reason when the summary is empty ($finishReason)", async (empty) => {
    const { call, ctx } = context("automatic");
    call.mockResolvedValueOnce({ finishReason: empty.finishReason, messages: [], text: " " });

    await expect(
      compact([user("First."), answer(filler), user("Second."), answer(filler), user("Now.")], ctx),
    ).rejects.toThrow(empty.hint);
  });

  it("adds the author's instructions to eve's checkpoint prompt", async () => {
    const { ctx, requests } = context("automatic");
    const strategy = runText({ instructions: "Keep every ticket ID." });

    await strategy(withHistory(ctx, [user("First."), answer(filler), user("Now.")]));

    expect(requests[0]!.instructions).toContain("Keep every ticket ID.");
  });

  describe("when a rewrite did not hold for one response", () => {
    const recent = [user("Read it."), ...toolTurn("a"), answer("Done."), user("Now.")];
    const earlier = [user("Old notes."), answer(filler), ...recent];
    const hasTool = (history: readonly EveModelMessage[]) =>
      history.some((message) => message.role === "tool");

    it("escalates from the verbatim tail to the text tail to the summary alone", async () => {
      const first = await compact(earlier, context("automatic").ctx);
      const second = await compact(first, context("automatic", true).ctx);
      const third = await compact(second, context("automatic", true).ctx);

      expect(hasTool(first)).toBe(true);
      expect(hasTool(second)).toBe(false);
      expect(second.length).toBeGreaterThan(3);
      expect(third).toEqual([...checkpointHead("SUMMARY"), user("Now.")]);
    });

    it("starts at the verbatim tail when the previous rewrite held", async () => {
      const withHead = [...(checkpointHead("EARLIER") as EveModelMessage[]), ...recent];

      expect(hasTool(await compact(withHead, context("automatic").ctx))).toBe(true);
    });

    it("summarizes down to the latest message after an overflow", async () => {
      const withHead = [...(checkpointHead("EARLIER") as EveModelMessage[]), ...recent];

      expect(hasTool(await compact(withHead, context("overflow").ctx))).toBe(false);
    });

    it("starts at the verbatim tail when the history has no checkpoint to escalate from", async () => {
      expect(hasTool(await compact(recent, context("automatic", true).ctx))).toBe(true);
    });

    it("goes to the summary alone when the previous tail held no tool turn", async () => {
      const kept = await compact(
        [
          ...(checkpointHead("EARLIER") as EveModelMessage[]),
          user("Question."),
          answer("Reply."),
          user("Now."),
        ],
        context("automatic", true).ctx,
      );

      expect(kept).toEqual([...checkpointHead("SUMMARY"), user("Now.")]);
    });

    it("ignores it for a manual compaction", async () => {
      const withHead = [...(checkpointHead("EARLIER") as EveModelMessage[]), ...recent];

      expect(await compact(withHead, context("manual", true).ctx)).toEqual(
        await compact(withHead, context("manual", false).ctx),
      );
    });
  });

  it("keeps the history without a model call while the request is within 0.9 of the window", async () => {
    const { call, ctx } = context("automatic", false, 90_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS);

    expect(await runText()(withHistory(ctx, [user("Now.")]))).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("compacts one token past the threshold, which counts the summary prompt's overhead", async () => {
    const { ctx, requests } = context(
      "automatic",
      false,
      90_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS + 1,
    );

    expect(
      await runText()(withHistory(ctx, [user("First."), answer(filler), user("Now.")])),
    ).toBeDefined();
    expect(requests).toHaveLength(1);
  });

  it("compacts at the author's threshold", async () => {
    const tokens = 70_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS;
    const strategy = runText({ threshold: 0.7 });
    const history = [user("First."), answer(filler), user("Now.")];

    expect(
      await strategy(withHistory(context("automatic", false, tokens).ctx, history)),
    ).toBeUndefined();
    expect(
      await strategy(withHistory(context("automatic", false, tokens + 1).ctx, history)),
    ).toBeDefined();
  });

  it.each(["manual", "overflow"] as const)(
    "compacts a %s request whatever the size",
    async (kind) => {
      const { requests, ctx } = context(kind, false, 10);

      expect(
        await runText()(withHistory(ctx, [user("First."), answer(filler), user("Now.")])),
      ).toBeDefined();
      expect(requests).toHaveLength(1);
    },
  );

  it.each([
    { finishReason: "length", hint: /reached its output token limit/ },
    { finishReason: "tool-calls", hint: /\(finish reason: tool-calls\)\.$/ },
    { finishReason: "error", hint: /\(finish reason: error\)\.$/ },
  ])(
    "rejects a non-empty summary when finishReason is $finishReason instead of stop",
    async (incomplete) => {
      const { call, ctx } = context("automatic");
      call.mockResolvedValueOnce({
        finishReason: incomplete.finishReason,
        messages: [answer("Truncated partial summary...")],
        text: "Truncated partial summary...",
      });

      await expect(
        compact(
          [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")],
          ctx,
        ),
      ).rejects.toThrow(incomplete.hint);
    },
  );

  it("keeps the configured recent window during manual compaction while omitting Continue.", async () => {
    const turns = Array.from({ length: 30 }, (_, index): EveModelMessage[] => [
      user(`Turn ${index} request`),
      answer(`Turn ${index} reply`),
    ]).flat();
    const { ctx } = context("manual", false, 5_000, {
      contextWindowTokens: 30_000,
      fixedTokens: 0,
    });

    const kept = [...(await runText({ threshold: 0.9 })(withHistory(ctx, turns)))!];

    expect(kept.slice(0, 1)).toEqual(eveCheckpointHead("SUMMARY"));
    expect(kept.slice(1)).toEqual(turns.slice(-10));
    expect(kept.some((message) => message.content === "Continue.")).toBe(false);
  });

  it("preserves all trailing unanswered user messages during overflow compaction", async () => {
    const history: EveModelMessage[] = [
      user("Earlier question"),
      answer("Earlier answer"),
      user("First unanswered message"),
      user("Second unanswered message"),
    ];
    const { ctx } = context("overflow", false, 1_900, {
      contextWindowTokens: 2_000,
      fixedTokens: 0,
    });

    const kept = await compact(history, ctx);

    expect(kept).toEqual([
      ...eveCheckpointHead("SUMMARY"),
      user("First unanswered message"),
      user("Second unanswered message"),
    ]);
  });

  it("keeps the recent tail under high fixedTokens with default summaryRatio and drops heavy tails when threshold <= 0.5", async () => {
    const turns = Array.from({ length: 12 }, (_, index): EveModelMessage[] => [
      user(`Turn ${index} request`),
      answer(`Turn ${index} reply`),
    ]).flat();
    const highFixed = context("automatic", false, 95_000, {
      contextWindowTokens: 200_000,
      fixedTokens: 60_000,
    });
    highFixed.ctx = {
      ...highFixed.ctx,
      tuning: { estimateRatio: 1, recompacting: false, summaryRatio: 1.6 },
    };

    const keptHighFixed = [
      ...(await runText({ threshold: 0.45 })(withHistory(highFixed.ctx, turns)))!,
    ];
    expect(keptHighFixed.length).toBeGreaterThan(2);

    const lowThreshold = context("automatic", false, 9_500, {
      contextWindowTokens: 20_000,
      fixedTokens: 0,
    });
    lowThreshold.call.mockResolvedValue({
      finishReason: "stop",
      messages: [answer("s".repeat(16_000))],
      text: "s".repeat(16_000),
    });
    const heavyTailHistory: EveModelMessage[] = [
      user("Old request"),
      answer("Old reply"),
      user("Read heavy tools"),
      ...Array.from({ length: 4 }, (_, index): EveModelMessage[] => [
        {
          content: [{ callId: `c${index}`, input: {}, toolName: "read", type: "tool-call" }],
          role: "assistant",
        },
        {
          content: [
            {
              callId: `c${index}`,
              output: "z".repeat(2_000),
              outputKind: "text",
              toolName: "read",
              type: "tool-result",
            },
          ],
          role: "tool",
        },
      ]).flat(),
      user("Next step"),
    ];

    const keptLowThreshold = [
      ...(await runText({ threshold: 0.45 })(withHistory(lowThreshold.ctx, heavyTailHistory)))!,
    ];
    expect(keptLowThreshold.some((message) => message.role === "tool")).toBe(false);
  });

  it("summarizes a tool result bigger than the history budget instead of failing the turn", async () => {
    const request = user("Read the export.");
    const history: EveModelMessage[] = [
      request,
      {
        content: [{ callId: "read", input: {}, toolName: "read_file", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [
          {
            callId: "read",
            output: "x".repeat(400_000),
            outputKind: "text",
            toolName: "read_file",
            type: "tool-result",
          },
        ],
        role: "tool",
      },
    ];
    const { call, ctx } = context(
      "automatic",
      false,
      110_000 + estimateTokens(toAiSdkMessages(history)),
      {
        contextWindowTokens: 200_000,
        fixedTokens: 110_000,
      },
    );

    const kept = await compact(history, ctx);
    expect(kept.slice(0, 1)).toEqual(eveCheckpointHead("SUMMARY"));
    expect(kept.at(-1)).toEqual(request);
    expect(estimateTokens(toAiSdkMessages(kept))).toBeLessThan(10_000);
    expect(call).toHaveBeenCalledOnce();
  });

  it("budgets the summary request's fixed prompt when it clears tool results", () => {
    expect(COMPACTION_PROMPT_OVERHEAD_TOKENS).toBe(
      estimateTokens([
        { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
        createFrameworkUserMessage("context.compaction", COMPACTION_PROMPT_ENVELOPE.prompt),
      ]),
    );
  });
});

describe("textCompaction({ placement })", () => {
  const history = [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")];

  it("keeps the live user turn after the summary when placement is bottom", async () => {
    const { ctx, requests } = context("automatic");

    const kept = [...(await runText({ placement: "bottom" })(withHistory(ctx, history)))!];

    expect(kept.slice(-2)).toEqual([...eveCheckpointHead("SUMMARY"), user("Now.")]);
    expect(extractPreviousCheckpoint(toAiSdkMessages(kept)).previousCheckpoint).toBe("SUMMARY");
    expect(
      kept.filter((message) => message.role === "user" && message.content === "Now."),
    ).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.messages)).toContain("First.");
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("Second.");
    expect(kept).toContainEqual(user("Second."));
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("Now.");
  });

  it("builds on the previous summary when it sits at the bottom", async () => {
    const first = context("automatic");
    const strategy = runText({ placement: "bottom" });
    const kept = [...(await strategy(withHistory(first.ctx, history)))!];

    const later = [
      ...kept.slice(0, -1),
      answer(filler),
      user("Later."),
      answer(filler),
      user("Now."),
    ];
    expect(extractPreviousCheckpoint(toAiSdkMessages(later)).previousCheckpoint).toBe("SUMMARY");

    const second = context("automatic", true);
    const next = [...(await strategy(withHistory(second.ctx, later)))!];

    expect(
      toAiSdkMessages(next).filter((message) => isSummaryMessage(message as never)),
    ).toHaveLength(1);
    expect(next.slice(-2)).toEqual([...eveCheckpointHead("SUMMARY"), user("Now.")]);
    expect(JSON.stringify(second.requests[0]!.messages)).not.toContain("Now.");
  });

  it("escalates to the summary alone with the live user turn when the tail does not fit", async () => {
    const strategy = runText({ placement: "bottom" });
    const recent = [
      user("Old notes."),
      answer(filler),
      user("Read it."),
      ...toolTurn("a"),
      answer("Done."),
      user("Now."),
    ];
    const first = [...(await strategy(withHistory(context("automatic").ctx, recent)))!];
    const second = [...(await strategy(withHistory(context("automatic", true).ctx, first)))!];
    const third = [...(await strategy(withHistory(context("automatic", true).ctx, second)))!];

    expect(first.some((message) => message.role === "tool")).toBe(true);
    expect(second.some((message) => message.role === "tool")).toBe(false);
    expect(third).toEqual([...eveCheckpointHead("SUMMARY"), user("Now.")]);
  });

  it("keeps the live turn and its tool loop verbatim and puts the summary after them mid-turn", async () => {
    const { ctx, requests } = context("automatic");
    const midTurn = [user("First."), answer(filler), user("Now."), ...toolTurn("live")];

    const kept = [...(await runText({ placement: "bottom" })(withHistory(ctx, midTurn)))!];

    expect(kept.slice(1, 4)).toEqual([user("Now."), ...toolTurn("live")]);
    expect(kept.slice(4, 5)).toEqual(eveCheckpointHead("SUMMARY"));
    expect(kept.at(-1)).toMatchObject({ kind: "execution.continuation" });
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("live");
    expect(JSON.stringify(requests[0]!.messages)).not.toContain("Now.");
  });

  it("rejects a placement other than top or bottom", () => {
    expect(() => textCompaction({ placement: "middle" as never })).toThrow("placement");
  });

  it("forwards providerOptions, reasoning, and maxOutputTokens", async () => {
    const { ctx, requests } = context("manual");
    const longHistory = [user("First."), answer(filler), user("Latest.")];

    const compacted = await runText({
      maxOutputTokens: 2048,
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      reasoning: "low",
    })(withHistory(ctx, longHistory));

    expect(compacted).toBeDefined();
    expect(requests[0]).toMatchObject({
      maxOutputTokens: 2048,
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      reasoning: "low",
    });
  });
});

describe("textCompaction({ thresholdTokens, keepRecentTokens })", () => {
  const history = [user("First."), answer(filler), user("Now.")];

  it("triggers at min(thresholdTokens, floor(window * threshold)) and recomputes per model window", async () => {
    const strategy = runText({ threshold: 0.9, thresholdTokens: 400_000 });

    const largeUnder = context("automatic", false, 400_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS, {
      contextWindowTokens: 1_000_000,
      fixedTokens: 0,
    });
    expect(await strategy(withHistory(largeUnder.ctx, history))).toBeUndefined();

    const largeOver = context("automatic", false, 400_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS + 1, {
      contextWindowTokens: 1_000_000,
      fixedTokens: 0,
    });
    expect(await strategy(withHistory(largeOver.ctx, history))).toBeDefined();

    const smallUnder = context("automatic", false, 180_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS, {
      contextWindowTokens: 200_000,
      fixedTokens: 0,
    });
    expect(await strategy(withHistory(smallUnder.ctx, history))).toBeUndefined();

    const smallOver = context("automatic", false, 180_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS + 1, {
      contextWindowTokens: 200_000,
      fixedTokens: 0,
    });
    expect(await strategy(withHistory(smallOver.ctx, history))).toBeDefined();
  });

  it("keeps more than 10 messages verbatim within keepRecentTokens without splitting tool pairs", async () => {
    const longHistory: EveModelMessage[] = [
      user(`Background ${"b".repeat(8_000)}`),
      answer(`Ack ${"a".repeat(8_000)}`),
      ...Array.from({ length: 6 }, (_, index) => [
        user(`Step ${index}`),
        ...toolTurn(`call-${index}`),
        answer(`Completed ${index}`),
      ]).flat(),
      user("What next?"),
    ];

    const defaultKept = [...(await runText()(withHistory(context("automatic").ctx, longHistory)))!];
    const tokenBoundedKept = [
      ...(await runText({ keepRecentTokens: 10_000 })(
        withHistory(context("automatic").ctx, longHistory),
      ))!,
    ];

    expect(defaultKept.length - 1).toBeLessThanOrEqual(10);
    expect(tokenBoundedKept.length - 1).toBeGreaterThan(10);
    expect(JSON.stringify(tokenBoundedKept)).toContain("Step 0");
    expect(JSON.stringify(tokenBoundedKept)).toContain("call-0");
    expect(JSON.stringify(tokenBoundedKept)).toContain("result call-0");
    expect(JSON.stringify(tokenBoundedKept)).not.toContain("Background bbb");

    const callIds = new Set<string>();
    const resultIds = new Set<string>();
    for (const message of tokenBoundedKept) {
      if (typeof message.content === "string") continue;
      for (const part of message.content) {
        if (part.type === "tool-call") callIds.add(part.callId);
        if (part.type === "tool-result") resultIds.add(part.callId);
      }
    }
    expect(resultIds).toEqual(callIds);
  });

  it("clamps oversized keepRecentTokens to leave room for the summary", async () => {
    const turns: EveModelMessage[] = Array.from({ length: 20 }, (_, index) => [
      user(`Turn ${index}: ${"u".repeat(1_600)}`),
      answer(`Reply ${index}: ${"r".repeat(1_600)}`),
    ]).flat();
    const { ctx } = context("automatic", false, 95_000, {
      contextWindowTokens: 100_000,
      fixedTokens: 0,
    });

    const kept = [...(await runText({ keepRecentTokens: 500_000 })(withHistory(ctx, turns)))!];

    expect(kept[0]).toMatchObject({ kind: "context.compaction", summary: true });
    expect(kept.length).toBeGreaterThan(12);
    expect(estimateTokens(toAiSdkMessages(kept))).toBeLessThanOrEqual(50_000);
  });

  it("keeps a live user request verbatim even when keepRecentTokens is smaller than the request", async () => {
    const liveRequest = `LIVE_START ${"requirements detail ".repeat(400)} LIVE_END`;
    const turns: EveModelMessage[] = [
      user("Earlier question."),
      answer("Earlier answer. ".repeat(100)),
      user(liveRequest),
    ];
    const { ctx } = context("automatic", false, 95_000, {
      contextWindowTokens: 100_000,
      fixedTokens: 0,
    });

    const kept = [...(await runText({ keepRecentTokens: 500 })(withHistory(ctx, turns)))!];

    expect(kept.at(-1)).toEqual(user(liveRequest));
  });

  it("does not replay a clipped duplicate of a large live request already retained in full under keepRecentTokens", async () => {
    const bigRequest = `BIG_START ${"requirement detail ".repeat(6_000)} BIG_END`;
    const turns: EveModelMessage[] = [
      user("Old turn 1."),
      answer("Old reply 1. ".repeat(1_000)),
      user(bigRequest),
      {
        content: [{ callId: "call-1", input: {}, toolName: "lookup", type: "tool-call" }],
        role: "assistant",
      },
      {
        content: [{ callId: "call-1", output: "ok", toolName: "lookup", type: "tool-result" }],
        role: "tool",
      },
    ];
    const { ctx } = context("automatic", false, 185_000, {
      contextWindowTokens: 200_000,
      fixedTokens: 0,
    });

    const kept = [...(await runText({ keepRecentTokens: 50_000 })(withHistory(ctx, turns)))!];
    const userMessages = kept.filter((m) => m.role === "user" && m.kind !== "context.compaction");
    expect(userMessages).toEqual([user(bigRequest)]);
    expect(kept.at(-1)?.role).toBe("tool");
  });

  it("uses the model context window for summary input when manually compacting many short messages under a low thresholdTokens cap", async () => {
    const turns: EveModelMessage[] = Array.from({ length: 200 }, (_, index) => [
      user(`Turn ${index}: keep invariant RULE_${index} active.`),
      answer(`Acknowledged RULE_${index}.`),
    ]).flat();
    const { ctx, requests } = context("manual", false, 8_000, {
      contextWindowTokens: 128_000,
      fixedTokens: 0,
    });

    const kept = [...(await runText({ thresholdTokens: 2_000 })(withHistory(ctx, turns)))!];

    expect(requests).toHaveLength(1);
    const promptText = JSON.stringify(requests[0]?.messages);
    expect(promptText).toContain("RULE_0");
    expect(promptText).toContain("RULE_199");
    expect(kept[0]).toMatchObject({ kind: "context.compaction", summary: true });
    expect(estimateTokens(toAiSdkMessages(kept))).toBeLessThanOrEqual(2_000);
  });

  it.each([0, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid thresholdTokens and keepRecentTokens (%s)",
    (bad) => {
      expect(() => textCompaction({ thresholdTokens: bad })).toThrow(
        '"thresholdTokens" must be a positive finite integer',
      );
      expect(() => textCompaction({ keepRecentTokens: bad })).toThrow(
        '"keepRecentTokens" must be a positive finite integer',
      );
    },
  );
});
