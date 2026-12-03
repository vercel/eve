import { describe, expect, it, vi } from "vitest";

import { estimateTokens } from "#harness/token-estimate.js";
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

  it("keeps the history when the model has no native compaction, and never summarizes", async () => {
    const ctx = context();

    expect(await nativeCompaction()(ctx)).toBeUndefined();
    expect(ctx.call).not.toHaveBeenCalled();
  });

  it("is named native and rejects a threshold outside 0 to 1", () => {
    expect(nativeCompaction().strategyName).toBe("native");
    expect(() => nativeCompaction({ threshold: 2 })).toThrow();
  });
});
