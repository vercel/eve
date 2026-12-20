import { describe, expect, it, vi } from "vitest";

import type { NativeCompactionPort } from "#context/core-host.js";
import { defaultCompactionHarness } from "#execution/core/compaction-harness.js";
import {
  compactionContext,
  toCompactionContext,
  type StrategyRun,
} from "#execution/compaction/strategy.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { isRecompacting } from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HarnessContext } from "#shared/harness-definition.js";

const history: HarnessModelMessage[] = [{ content: "hello", kind: "user", role: "user" }];
const eveHistory: EveModelMessage[] = [{ content: "hello", kind: "user", role: "user" }];

function baseContext(overrides: Partial<HarnessContext> = {}): HarnessContext {
  return {
    channel: { kind: "unknown", metadata: {} },
    history: eveHistory,
    input: "hello",
    instructions: [{ text: "Be concise." }],
    model: {
      contextWindowTokens: 200_000,
      id: "gpt-5",
      maxOutputTokens: 8_000,
      reasoning: "medium",
    },
    now: new Date("2026-01-01T00:00:00.000Z"),
    session: { auth: { current: null, initiator: null }, id: "s" },
    tools: {
      lookup: {
        description: "Find sources.",
        name: "lookup",
        visibility: "direct",
      },
    },
    turn: { id: "turn_0", input: [{ kind: "text", text: "hello" }], status: "running" },
    view: emptySessionView(),
    ...overrides,
  };
}

function run(overrides: Partial<StrategyRun> = {}): StrategyRun {
  return {
    abortSignal: new AbortController().signal,
    base: async () => baseContext(),
    call: () => Promise.reject(new Error("unused")),
    estimateRatio: 1.3,
    fixedTokens: 650,
    identity: () => Promise.resolve({ modelId: "gpt-5", provider: "openai.responses" }),
    model: { contextWindowTokens: 200_000, maxOutputTokens: 8_000, reasoning: "medium" },
    overflow: false,
    recompacting: false,
    requested: false,
    summaryRatio: 1.3,
    ...overrides,
  };
}

describe("compactionContext", () => {
  it("builds unified HarnessCompactContext with SessionFrame, snapshots, tokens, and model identity", async () => {
    const ctx = await compactionContext(run(), { history, tokens: 1_234 });

    expect(ctx).toMatchObject({
      channel: { kind: "unknown", metadata: {} },
      fixedTokens: 650,
      history: eveHistory,
      input: "hello",
      instructions: [{ text: "Be concise." }],
      model: {
        contextWindowTokens: 200_000,
        id: "gpt-5",
        maxOutputTokens: 8_000,
        provider: "openai.responses",
        reasoning: "medium",
      },
      overflow: false,
      requested: false,
      session: { auth: { current: null, initiator: null }, id: "s" },
      tokens: 1_234,
      tools: {
        lookup: { description: "Find sources.", name: "lookup", visibility: "direct" },
      },
      turn: { id: "turn_0", status: "running" },
    });
    expect(Object.keys(ctx)).not.toContain("estimateRatio");
    expect(Object.keys(ctx)).not.toContain("recompacting");
  });

  it("adapts HarnessCompactContext to public CompactionContext preserving modelId, internals, and lazy history", async () => {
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

    const unified = await compactionContext(run({ recompacting: true }), {
      history: original,
      tokens: 1_234,
    });
    const adapted = toCompactionContext(unified);

    expect(reads).toBe(0);
    expect(isRecompacting(adapted)).toBe(true);
    expect(adapted.model).toEqual({
      contextWindowTokens: 200_000,
      maxOutputTokens: 8_000,
      modelId: "gpt-5",
      provider: "openai.responses",
    });
    expect(adapted.session).toEqual({ id: "s" });
    expect(adapted.history).toEqual([{ content: "hello", kind: "user", role: "user" }]);
    expect(reads).toBe(1);
  });

  it("scales eve's estimate by the measured ratio, so it compares with the window", async () => {
    const ctx = await compactionContext(run(), { history, tokens: 10 });

    expect(ctx.estimate(eveHistory)).toBeCloseTo(estimateTokens(history) * 1.3);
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

  it("normalizes file parts whose data is a URL or bytes into canonical EveFilePart sources", async () => {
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

    expect(seen).toEqual([
      {
        content: [
          {
            mediaType: "application/pdf",
            source: { kind: "url", url: "https://example.com/report.pdf" },
            type: "file",
          },
          {
            mediaType: "image/png",
            source: { data: "AQID", kind: "base64" },
            type: "file",
          },
          {
            mediaType: "image/gif",
            source: { data: "BAUG", kind: "base64" },
            type: "file",
          },
        ],
        kind: "user",
        role: "user",
      },
    ]);
  });

  it("bridges legacy CompactionCallRequest system and promptCache without leaking legacy fields", async () => {
    const calls: Array<{
      readonly request: Parameters<StrategyRun["call"]>[0];
      readonly options: Parameters<StrategyRun["call"]>[1];
    }> = [];
    const unified = await compactionContext(
      run({
        call: async (request, options) => {
          calls.push({ options, request });
          return { finishReason: "stop", messages: [], text: "ok" };
        },
      }),
      { history, tokens: 10 },
    );
    const adapted = toCompactionContext(unified);

    await adapted.call({ messages: history, tools: "turn" });
    await adapted.call({ messages: history, promptCache: "none", tools: "turn" });
    await adapted.call({ messages: history, promptCache: "turn", tools: "turn" });
    await adapted.call({ messages: history, system: "" });
    await adapted.call({ messages: history, system: "Summarize." });

    expect(calls).toEqual([
      {
        options: { promptCache: "none" },
        request: { messages: eveHistory, tools: "turn" },
      },
      {
        options: { promptCache: "none" },
        request: { messages: eveHistory, tools: "turn" },
      },
      {
        options: { promptCache: "turn" },
        request: { messages: eveHistory, tools: "turn" },
      },
      {
        options: { promptCache: "none" },
        request: { instructions: [], messages: eveHistory },
      },
      {
        options: { promptCache: "none" },
        request: { instructions: "Summarize.", messages: eveHistory },
      },
    ]);
    for (const { request } of calls) {
      expect(request).not.toHaveProperty("system");
      expect(request).not.toHaveProperty("promptCache");
    }
  });

  it("exposes ctx.native from StrategyRun.nativeCompaction without coreHost and runs defaultCompactionHarness fallback", async () => {
    const compactMock = vi.fn(async () => [
      { content: "native compacted", role: "assistant" as const },
    ]);
    const preserveMock = vi.fn(
      (
        summarize: (
          ctx: import("#shared/compaction-strategy.js").CompactionContext,
        ) => Promise<
          readonly import("#shared/history-message.js").StoredHistoryMessage[] | undefined
        >,
      ) =>
        async (ctx: import("#shared/compaction-strategy.js").CompactionContext) => {
          const rest = await summarize(ctx);
          return rest === undefined
            ? undefined
            : ([{ content: "native-record", role: "assistant" as const }, ...rest] as const);
        },
    );
    const nativePort: NativeCompactionPort = {
      nativeFor: () => ({
        compact: compactMock,
        isTrigger: () => false,
        keepRecord: preserveMock,
        prepare: ({ messages, providerOptions }) => ({ messages: [...messages], providerOptions }),
      }),
      prepareNative: (_profile, req) => ({
        messages: [...req.messages],
        providerOptions: req.providerOptions,
      }),
      warnUnreadable: () => undefined,
    };

    const ctx = await compactionContext(run({ nativeCompaction: nativePort, requested: true }), {
      history,
      tokens: 10,
    });
    expect(ctx.native).toBeDefined();
    expect(await ctx.native!.isEnabled()).toBe(true);
    expect(await ctx.native!.compact({ threshold: 0.7 })).toEqual([
      { content: "native compacted", role: "assistant" },
    ]);
    expect(compactMock).toHaveBeenCalledWith(expect.anything(), 0.7);

    const preserved = await ctx.native!.preserveNativeRecords(async () => [
      { content: "summary", kind: "context.compaction", role: "user" },
    ]);
    expect(preserved).toEqual([
      { content: "native-record", role: "assistant" },
      { content: "summary", kind: "context.compaction", role: "user" },
    ]);

    compactMock.mockRejectedValueOnce(new Error("native endpoint error"));
    const compactLayer = defaultCompactionHarness.layers[0]!.compact!;
    const fallbackCtx = await compactionContext(
      run({
        call: async () => ({
          finishReason: "stop",
          messages: [{ content: "fallback text", role: "assistant" }],
          text: "fallback text",
        }),
        nativeCompaction: nativePort,
        requested: true,
      }),
      { history, tokens: 10 },
    );
    const fallbackResult = await compactLayer(fallbackCtx, async () => undefined);
    expect(fallbackResult?.[0]).toEqual({ content: "native-record", role: "assistant" });
  });

  it("exposes threshold and tuning on HarnessCompactContext so defaultCompactionHarness works on cloned contexts without INTERNALS WeakMap", async () => {
    const longHistory = Array.from({ length: 14 }, (_, i) =>
      i % 2 === 0
        ? ({ content: `User message ${i} ${"x".repeat(400)}`, kind: "user", role: "user" } as const)
        : ({ content: `Assistant reply ${i} ${"y".repeat(400)}`, role: "assistant" } as const),
    );
    const baseCtx = await compactionContext(
      run({
        call: async () => ({
          finishReason: "stop",
          messages: [{ content: "cloned summary", role: "assistant" }],
          text: "cloned summary",
        }),
        defaultThreshold: 0.5,
        estimateRatio: 1.25,
        recompacting: true,
        requested: false,
        summaryRatio: 1.1,
      }),
      {
        history: longHistory,
        tokens: 110_000,
      },
    );
    expect(baseCtx.threshold).toBe(0.5);
    expect(baseCtx.tuning).toEqual({
      estimateRatio: 1.25,
      recompacting: true,
      summaryRatio: 1.1,
    });

    const clonedCtx = { ...baseCtx, history: [...baseCtx.history] };
    const compactLayer = defaultCompactionHarness.layers[0]!.compact!;
    const compacted = await compactLayer(clonedCtx, async () => undefined);
    expect(compacted).toBeDefined();
    expect(JSON.stringify(compacted)).toContain("cloned summary");
  });
});
