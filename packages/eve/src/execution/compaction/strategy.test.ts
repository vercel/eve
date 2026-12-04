import { describe, expect, it } from "vitest";

import { compactionContext, type StrategyRun } from "#execution/compaction/strategy.js";
import { isRecompacting } from "#shared/compaction-strategy.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";

const history: HarnessModelMessage[] = [{ content: "hello", kind: "user", role: "user" }];

function run(overrides: Partial<StrategyRun> = {}): StrategyRun {
  return {
    abortSignal: new AbortController().signal,
    call: () => Promise.reject(new Error("unused")),
    estimateRatio: 1.3,
    fixedTokens: 500,
    identity: () => Promise.resolve({ modelId: "gpt-5", provider: "openai.responses" }),
    model: { contextWindowTokens: 200_000, maxOutputTokens: 8_000 },
    overflow: false,
    recompacting: false,
    requested: false,
    sessionId: "s",
    summaryRatio: 1.3,
    ...overrides,
  };
}

describe("compactionContext", () => {
  it("builds the context from the run, the measured tokens and the model's identity", async () => {
    const ctx = await compactionContext(run(), { history, tokens: 1_234 });

    expect(ctx).toMatchObject({
      fixedTokens: 650,
      history,
      model: {
        contextWindowTokens: 200_000,
        maxOutputTokens: 8_000,
        modelId: "gpt-5",
        provider: "openai.responses",
      },
      overflow: false,
      requested: false,
      session: { id: "s" },
      tokens: 1_234,
    });
    expect(Object.keys(ctx)).not.toContain("estimateRatio");
    expect(Object.keys(ctx)).not.toContain("recompacting");
  });

  it("scales eve's estimate by the measured ratio, so it compares with the window", async () => {
    const ctx = await compactionContext(run(), { history, tokens: 10 });

    expect(ctx.estimate(history)).toBeCloseTo(estimateTokens(history) * 1.3);
  });

  it("tells only the context eve built that it is recompacting", async () => {
    const ctx = await compactionContext(run({ recompacting: true }), { history, tokens: 10 });

    expect(isRecompacting(ctx)).toBe(true);
    expect(isRecompacting({ ...ctx })).toBe(false);
    expect(isRecompacting(await compactionContext(run(), { history, tokens: 10 }))).toBe(false);
  });

  it.each([
    ["a requested compaction", { requested: true }],
    ["an overflow retry", { overflow: true }],
  ])("marks %s on the context", async (_name, flags) => {
    const ctx = await compactionContext(run(flags), { history, tokens: 10 });

    expect({ overflow: ctx.overflow, requested: ctx.requested }).toEqual({
      overflow: false,
      requested: false,
      ...flags,
    });
  });

  it("rejects a compaction that is requested and an overflow retry at once", async () => {
    await expect(
      compactionContext(run({ overflow: true, requested: true }), { history, tokens: 10 }),
    ).rejects.toThrow("either requested or an overflow retry, never both");
  });

  it("clones history lazily on first read and reuses the copy", async () => {
    let reads = 0;
    const original = [
      {
        get content() {
          reads += 1;
          return "hello";
        },
        kind: "user",
        role: "user",
      },
    ] as HarnessModelMessage[];

    const ctx = await compactionContext(run(), { history: original, tokens: 1 });
    expect(reads).toBe(0);

    const first = ctx.history;
    expect(reads).toBe(1);
    expect(ctx.history).toBe(first);
    expect(reads).toBe(1);
  });

  it("hands the strategy a copy, so editing it in place leaves the history untouched", async () => {
    const original: HarnessModelMessage[] = [
      { content: [{ text: "hello", type: "text" }], kind: "user", role: "user" },
    ];

    const ctx = await compactionContext(run(), { history: original, tokens: 1 });
    const first = ctx.history[0];
    if (Array.isArray(first?.content)) (first.content[0] as { text: string }).text = "edited";

    expect(original[0]?.content).toEqual([{ text: "hello", type: "text" }]);
  });

  it("copies file parts whose data is a URL or bytes", async () => {
    const url = new URL("https://example.com/report.pdf");
    const bytes = new Uint8Array([1, 2, 3]);
    const buffer = Buffer.from([4, 5, 6]);
    const original: HarnessModelMessage[] = [
      {
        content: [
          { data: url, mediaType: "application/pdf", type: "file" },
          { data: bytes, mediaType: "image/png", type: "file" },
          { data: buffer, mediaType: "image/gif", type: "file" },
        ],
        kind: "user",
        role: "user",
      },
    ];

    const { history: seen } = await compactionContext(run(), { history: original, tokens: 1 });

    expect(seen).toEqual(original);
    const parts = (seen[0]?.content ?? []) as { data: unknown }[];
    expect(parts[0]?.data).toBeInstanceOf(URL);
    expect(parts[0]?.data).not.toBe(url);
    expect(parts[1]?.data).toBeInstanceOf(Uint8Array);
    expect(parts[1]?.data).not.toBe(bytes);
    expect(Buffer.isBuffer(parts[2]?.data)).toBe(true);
    expect(parts[2]?.data).not.toBe(buffer);
  });
});
