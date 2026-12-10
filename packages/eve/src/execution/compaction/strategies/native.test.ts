import { describe, expect, it, vi } from "vitest";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { type CompactionContext, withCompactionInternals } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { nativeCompaction } from "./native.js";

const history: StoredHistoryMessage[] = [
  { content: "First.", kind: "user", role: "user" },
  { content: [{ text: "Answer.", type: "text" }], role: "assistant" },
];

function context(nativeCompact?: ReturnType<typeof vi.fn>) {
  const base: CompactionContext = {
    abortSignal: new AbortController().signal,
    call: vi.fn(),
    estimate: estimateTokens,
    fixedTokens: 0,
    history,
    model: { contextWindowTokens: 100_000, modelId: "gpt-5", provider: "openai.responses" },
    overflow: false,
    requested: false,
    session: { id: "session" },
    tokens: 95_000,
  };
  return nativeCompact === undefined
    ? base
    : withCompactionInternals(base, {
        nativeCompaction: { compact: nativeCompact } as never,
        recompacting: false,
      });
}

describe("nativeCompaction()", () => {
  it("runs the model's own compaction at the configured fraction", async () => {
    const compact = vi.fn(async () => history);
    const result = await nativeCompaction({ threshold: 0.8 })(context(compact));

    expect(result).toBe(history);
    expect(compact).toHaveBeenCalledWith(expect.anything(), 0.8);
  });

  it.each([
    ["below the threshold", { requested: false, tokens: 10 }],
    ["on a requested compaction", { requested: true }],
    ["on an overflow retry", { overflow: true }],
  ])(
    "throws on a model with no native compaction, %s, without summarizing",
    async (_name, flags) => {
      const ctx = { ...context(), ...flags };

      await expect(nativeCompaction()(ctx)).rejects.toThrow(
        /openai\.responses\/gpt-5 has none.*defaultCompaction\(\) or textCompaction\(\)/,
      );
      expect(ctx.call).not.toHaveBeenCalled();
    },
  );

  it("rejects a threshold outside 0 to 1 when it is built", () => {
    expect(() => nativeCompaction({ threshold: 2 })).toThrow();
  });
});
