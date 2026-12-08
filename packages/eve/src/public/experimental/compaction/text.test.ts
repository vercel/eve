import { describe, expect, it, vi } from "vitest";

import { createFrameworkUserMessage } from "#harness/messages.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  type CompactionCallRequest,
  type CompactionContext,
  isRecompacting,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import {
  COMPACTION_PROMPT_ENVELOPE,
  COMPACTION_PROMPT_OVERHEAD_TOKENS,
} from "./checkpoint-prompt.js";
import { checkpointHead } from "./default-engine.js";
import { textCompaction } from "./text.js";

const user = (text: string): StoredHistoryMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): StoredHistoryMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const toolTurn = (id: string): StoredHistoryMessage[] => [
  {
    content: [{ input: {}, toolCallId: id, toolName: "lookup", type: "tool-call" }],
    role: "assistant",
  },
  {
    content: [
      {
        output: { type: "text", value: `result ${id}` },
        toolCallId: id,
        toolName: "lookup",
        type: "tool-result",
      },
    ],
    role: "tool",
  },
];
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);

type Kind = "automatic" | "manual" | "overflow";

function context(kind: Kind, recompacting = false, tokens = 100_000) {
  const requests: CompactionCallRequest[] = [];
  const call = vi.fn(async (request: CompactionCallRequest) => {
    requests.push(request);
    return { finishReason: "stop", messages: [answer("SUMMARY")], text: "SUMMARY" };
  });
  const ctx = withCompactionInternals(
    {
      abortSignal: new AbortController().signal,
      call,
      estimate: estimateTokens,
      fixedTokens: 0,
      history: [],
      model: { contextWindowTokens: 100_000, modelId: "gpt-5", provider: "openai.responses" },
      overflow: kind === "overflow",
      requested: kind === "manual",
      session: { id: "session" },
      tokens,
    },
    { recompacting },
  );
  return { call, ctx, requests };
}

const withHistory = (ctx: CompactionContext, history: readonly StoredHistoryMessage[]) =>
  withCompactionInternals({ ...ctx, history }, { recompacting: isRecompacting(ctx) });

const compact = async (history: readonly StoredHistoryMessage[], ctx: CompactionContext) => [
  ...(await textCompaction()(withHistory(ctx, history)))!,
];

const longHistory = [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")];

describe("textCompaction()", () => {
  it("summarizes through ctx.call() and keeps the checkpoint head first", async () => {
    const { ctx, requests } = context("automatic");

    const kept = await compact(
      [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")],
      ctx,
    );

    expect(requests).toHaveLength(1);
    expect(kept.slice(0, 2)).toEqual(checkpointHead("SUMMARY"));
    expect(kept.at(-1)).toEqual(user("Now."));
  });

  it.each([
    {
      feedback: "You ran out of output tokens",
      finishReason: "length",
      hint: /used its whole output token budget/,
    },
    {
      feedback: "Your reply had no summary text.",
      finishReason: "stop",
      hint: /\(finish reason: stop\)\.$/,
    },
  ])(
    "asks again, then names the finish reason when the summary stays empty ($finishReason)",
    async (empty) => {
      const { call, ctx } = context("automatic");
      call.mockResolvedValue({ finishReason: empty.finishReason, messages: [], text: " " });

      await expect(compact(longHistory, ctx)).rejects.toThrow(empty.hint);

      expect(call.mock.calls).toHaveLength(3);
      expect(JSON.stringify(call.mock.calls[1]![0].messages.at(-1))).toContain(empty.feedback);
    },
  );

  it.each([
    { expected: 5_000, label: "half the room above the threshold", threshold: undefined },
    { expected: 8_000, label: "a tenth of the threshold", threshold: 0.8 },
  ])(
    "caps the summary text at $label and says so in the prompt",
    async ({ expected, threshold }) => {
      const { ctx, requests } = context("automatic");

      await textCompaction(threshold === undefined ? {} : { threshold })(
        withHistory(ctx, longHistory),
      );

      expect(requests[0]!.maxTextTokens).toBe(expected);
      expect(requests[0]!.system).toContain(`Keep the summary under ${expected} tokens.`);
    },
  );

  it("caps the summary text at the author's maxSummaryTokens", async () => {
    const { ctx, requests } = context("automatic");

    await textCompaction({ maxSummaryTokens: 2_000 })(withHistory(ctx, longHistory));

    expect(requests[0]!.maxTextTokens).toBe(2_000);
  });

  it("rejects a maxSummaryTokens below 1", () => {
    expect(() => textCompaction({ maxSummaryTokens: 0 })).toThrow(/maxSummaryTokens/);
  });

  it.each([
    {
      feedback: "Your summary passed the 5000-token limit and was cut off.",
      finishReason: "text-limit",
    },
    {
      feedback: "You ran out of output tokens before finishing the summary",
      finishReason: "length",
    },
  ])("asks again, naming why, when a summary is cut off ($finishReason)", async (cut) => {
    const { call, ctx } = context("automatic");
    call.mockResolvedValueOnce({ finishReason: cut.finishReason, messages: [], text: "Cut" });

    const kept = await compact(longHistory, ctx);

    expect(call.mock.calls).toHaveLength(2);
    expect(JSON.stringify(call.mock.calls[1]![0].messages.at(-1))).toContain(cut.feedback);
    expect(kept.slice(0, 2)).toEqual(checkpointHead("SUMMARY"));
  });

  it("keeps the cut-off summary when every attempt passes the limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { call, ctx } = context("automatic");
    call.mockResolvedValue({ finishReason: "text-limit", messages: [], text: "CUT" });

    const kept = await compact(longHistory, ctx);

    expect(call.mock.calls).toHaveLength(3);
    expect(kept.slice(0, 2)).toEqual(checkpointHead("CUT"));
  });

  it("adds the author's instructions to eve's checkpoint prompt", async () => {
    const { ctx, requests } = context("automatic");
    const strategy = textCompaction({ instructions: "Keep every ticket ID." });

    await strategy(withHistory(ctx, [user("First."), answer(filler), user("Now.")]));

    expect(requests[0]!.system).toContain("Keep every ticket ID.");
  });

  describe("when a rewrite did not hold for one response", () => {
    const recent = [user("Read it."), ...toolTurn("a"), answer("Done."), user("Now.")];
    const earlier = [user("Old notes."), answer(filler), ...recent];
    const hasTool = (history: readonly StoredHistoryMessage[]) =>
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
      const withHead = [...(checkpointHead("EARLIER") as StoredHistoryMessage[]), ...recent];

      expect(hasTool(await compact(withHead, context("automatic").ctx))).toBe(true);
    });

    it("summarizes down to the latest message after an overflow", async () => {
      const withHead = [...(checkpointHead("EARLIER") as StoredHistoryMessage[]), ...recent];

      expect(hasTool(await compact(withHead, context("overflow").ctx))).toBe(false);
    });

    it("starts at the verbatim tail when the history has no checkpoint to escalate from", async () => {
      expect(hasTool(await compact(recent, context("automatic", true).ctx))).toBe(true);
    });

    it("goes to the summary alone when the previous tail held no tool turn", async () => {
      const kept = await compact(
        [
          ...(checkpointHead("EARLIER") as StoredHistoryMessage[]),
          user("Question."),
          answer("Reply."),
          user("Now."),
        ],
        context("automatic", true).ctx,
      );

      expect(kept).toEqual([...checkpointHead("SUMMARY"), user("Now.")]);
    });

    it("ignores it for a manual compaction", async () => {
      const withHead = [...(checkpointHead("EARLIER") as StoredHistoryMessage[]), ...recent];

      expect(await compact(withHead, context("manual", true).ctx)).toEqual(
        await compact(withHead, context("manual", false).ctx),
      );
    });
  });

  it("keeps the history without a model call while the request is within 0.9 of the window", async () => {
    const { call, ctx } = context("automatic", false, 90_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS);

    expect(await textCompaction()(withHistory(ctx, [user("Now.")]))).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("compacts one token past the threshold, which counts the summary prompt's overhead", async () => {
    const { ctx, requests } = context(
      "automatic",
      false,
      90_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS + 1,
    );

    expect(
      await textCompaction()(withHistory(ctx, [user("First."), answer(filler), user("Now.")])),
    ).toBeDefined();
    expect(requests).toHaveLength(1);
  });

  it("compacts at the author's threshold", async () => {
    const tokens = 70_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS;
    const strategy = textCompaction({ threshold: 0.7 });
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
        await textCompaction()(withHistory(ctx, [user("First."), answer(filler), user("Now.")])),
      ).toBeDefined();
      expect(requests).toHaveLength(1);
    },
  );

  it("budgets the summary request's fixed prompt when it clears tool results", () => {
    expect(COMPACTION_PROMPT_OVERHEAD_TOKENS).toBe(
      estimateTokens([
        { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
        createFrameworkUserMessage("context.compaction", COMPACTION_PROMPT_ENVELOPE.prompt),
      ]),
    );
  });
});
