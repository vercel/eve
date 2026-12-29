import { describe, expect, it, vi } from "vitest";

import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { Harness, HarnessCompactContext } from "#shared/harness-definition.js";

import {
  assertThreshold,
  belowThreshold,
  budgetAgainstWindow,
  budgetAt,
  historyBudget,
  thresholdTokens,
} from "./budget.js";
import { COMPACTION_PROMPT_OVERHEAD_TOKENS } from "./checkpoint-prompt.js";
import { textCompaction } from "./text.js";

describe("thresholdTokens", () => {
  it("is a share of the model's context window", () => {
    expect(thresholdTokens(1_000_000, 0.9)).toBe(900_000);
    expect(thresholdTokens(200_000, 0.5)).toBe(100_000);
    expect(thresholdTokens(1_001, 0.5)).toBe(500);
  });

  it("is 200k tokens for a model whose window it doesn't know", () => {
    expect(thresholdTokens(undefined, 0.9)).toBe(200_000);
  });

  it("is at least one token", () => {
    expect(thresholdTokens(1_000, 0)).toBe(1);
  });

  it("combines thresholdTokens ceiling with window fraction", () => {
    expect(thresholdTokens(1_000_000, 0.9, 400_000)).toBe(400_000);
    expect(thresholdTokens(200_000, 0.9, 400_000)).toBe(180_000);
    expect(thresholdTokens(undefined, 0.9, 40_000)).toBe(40_000);
    expect(thresholdTokens(undefined, 0.9, 400_000)).toBe(200_000);
  });
});

describe("budgetAt", () => {
  it("compacts past a share of the window and down to half of it", () => {
    expect(budgetAt(1_000_000, 0.9)).toEqual({ target: 500_000, threshold: 900_000 });
  });

  it("keeps the target strictly below the threshold for thresholds at or below half the window", () => {
    expect(budgetAt(200_000, 0.4)).toEqual({ target: 48_000, threshold: 80_000 });
    expect(budgetAt(20_000, 0.45)).toEqual({ target: 5_400, threshold: 9_000 });
    expect(budgetAt(20_000, 0.5)).toEqual({ target: 6_000, threshold: 10_000 });
  });

  it("caps threshold and target when thresholdTokens is below the window share", () => {
    expect(budgetAt(1_000_000, 0.9, 400_000)).toEqual({ target: 240_000, threshold: 400_000 });
    expect(budgetAt(200_000, 0.9, 400_000)).toEqual({ target: 100_000, threshold: 180_000 });
  });

  it("aims for 100k tokens when the window is unknown", () => {
    expect(budgetAt(undefined, 0.9)).toEqual({ target: 100_000, threshold: 200_000 });
  });
});

describe("budgetAgainstWindow", () => {
  it("compacts past the whole window and down to half of it", () => {
    expect(budgetAgainstWindow(200_000)).toEqual({ target: 100_000, threshold: 200_000 });
  });
});

describe("assertThreshold", () => {
  it.each([0, 0.5, 1])("accepts %s", (fraction) => {
    expect(() => assertThreshold(fraction)).not.toThrow();
  });

  it.each([-0.2, 1.5, Number.NaN])("rejects %s", (fraction) => {
    expect(() => assertThreshold(fraction)).toThrow("a fraction of the context window from 0 to 1");
  });
});

describe("belowThreshold", () => {
  const at = (tokens: number, flags: { overflow?: boolean; requested?: boolean } = {}) => ({
    overflow: false,
    requested: false,
    tokens,
    ...flags,
  });

  it("holds until the tokens, with the overhead, pass the threshold", () => {
    expect(belowThreshold(at(900), 1_000, 100)).toBe(true);
    expect(belowThreshold(at(901), 1_000, 100)).toBe(false);
  });

  it("never holds for a requested compaction or an overflow retry", () => {
    expect(belowThreshold(at(1, { requested: true }), 1_000)).toBe(false);
    expect(belowThreshold(at(1, { overflow: true }), 1_000)).toBe(false);
  });
});

describe("historyBudget", () => {
  it("scales the target proportionally from the remaining threshold after subtracting the fixed part", () => {
    expect(
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 1, fixedTokens: 1_000, summaryRatio: 1 },
      ),
    ).toEqual({
      target: 4_500,
      threshold: 9_000,
    });
  });

  it("converts the target into estimate units", () => {
    expect(
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 2, fixedTokens: 1_000, summaryRatio: 2 },
      ),
    ).toEqual({ target: 2_000, threshold: 4_000 });
  });

  it("budgets the threshold in estimator units, like the target", () => {
    expect(
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 1.6, fixedTokens: 0, summaryRatio: 1.6 },
      ),
    ).toEqual({ target: 3_125, threshold: 6_250 });
  });

  it("budgets the threshold at the harness's ratio and the target at the summary's", () => {
    expect(
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 1, fixedTokens: 0, summaryRatio: 1.6 },
      ),
    ).toEqual({ target: 3_125, threshold: 10_000 });
  });

  it("keeps the target proportional instead of collapsing to one token under high fixedTokens and summaryRatio", () => {
    expect(
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 1, fixedTokens: 2_600, summaryRatio: 2 },
      ),
    ).toEqual({ target: 1_850, threshold: 7_400 });

    const highFixed = historyBudget(budgetAt(200_000, 0.45), {
      estimateRatio: 1,
      fixedTokens: 60_000,
      summaryRatio: 1.6,
    });
    expect(highFixed).toEqual({ target: 11_250, threshold: 30_000 });
    expect(highFixed.target).toBeGreaterThan(1);
    expect(highFixed.target).toBeLessThan(highFixed.threshold);
  });

  it("throws when the fixed part alone reaches the threshold", () => {
    expect(() =>
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 1, fixedTokens: 10_000, summaryRatio: 1 },
      ),
    ).toThrow(CompactionOverLimitError);
  });

  it("compares the fixed part with the threshold in provider tokens", () => {
    expect(() =>
      historyBudget(
        { target: 5_000, threshold: 10_000 },
        { estimateRatio: 2, fixedTokens: 5_000, summaryRatio: 2 },
      ),
    ).toThrow(CompactionOverLimitError);
  });
});

const user = (text: string): EveModelMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): EveModelMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const history = [
  user("First."),
  answer("Alice reviewed the quarterly numbers. ".repeat(400)),
  user("Now."),
];

const run = (harness: Harness, ctx: HarnessCompactContext) =>
  harness.layers[0]!.compact!(ctx, async () => undefined);

function context(overrides: Partial<HarnessCompactContext> & { window?: number | null } = {}) {
  const { window = 10_000, ...rest } = overrides;
  const call = vi.fn(async () => ({
    finishReason: "stop",
    messages: [answer("SUMMARY")],
    text: "SUMMARY",
  }));
  const ctx: HarnessCompactContext = {
    abortSignal: new AbortController().signal,
    call,
    channel: { kind: "unknown", metadata: {} },
    estimate: (messages) => estimateTokens(toAiSdkMessages(messages)),
    fixedTokens: 0,
    getHistory: async () => history,
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: {
      id: "gpt-5",
      provider: "openai.responses",
      ...(window !== null && { contextWindowTokens: window }),
    },
    now: new Date(0),
    overflow: false,
    requested: false,
    session: { id: "session" } as never,
    tokens: 9_500,
    turn: null,
    view: {} as never,
    ...rest,
  };
  return { call, ctx };
}

describe("textCompaction() budget", () => {
  it("makes no model call while the request is within the threshold", async () => {
    const { call, ctx } = context({ tokens: 9_000 - COMPACTION_PROMPT_OVERHEAD_TOKENS });

    expect(await run(textCompaction(), ctx)).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("compacts past the threshold", async () => {
    const { call, ctx } = context();

    expect(await run(textCompaction(), ctx)).toBeDefined();
    expect(call).toHaveBeenCalledOnce();
  });

  it("compacts against the whole window when the fixed part exceeds the threshold but not the window", async () => {
    const { call, ctx } = context({ fixedTokens: 9_200, tokens: 9_900 });

    expect(await run(textCompaction(), ctx)).toBeDefined();
    expect(call).toHaveBeenCalledOnce();
  });

  it("throws when the fixed part leaves no room in the window either", async () => {
    const { call, ctx } = context({ fixedTokens: 10_000, tokens: 10_500 });

    await expect(run(textCompaction(), ctx)).rejects.toThrow(
      /leave no room for the conversation in this model's ~10000-token context window/,
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("sends the request as it is when the window is unknown and the fixed part exceeds 200k", async () => {
    const { call, ctx } = context({ fixedTokens: 200_000, tokens: 201_000, window: null });

    expect(await run(textCompaction(), ctx)).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });

  it("throws for a requested compaction instead of falling back to the window", async () => {
    const { call, ctx } = context({ fixedTokens: 9_500, requested: true });

    await expect(run(textCompaction(), ctx)).rejects.toThrow(CompactionOverLimitError);
    expect(call).not.toHaveBeenCalled();
  });

  it.each([-0.1, 1.5, Number.NaN])("rejects threshold %s when it is created", (threshold) => {
    expect(() => textCompaction({ threshold })).toThrow(
      "a fraction of the context window from 0 to 1",
    );
  });
});
