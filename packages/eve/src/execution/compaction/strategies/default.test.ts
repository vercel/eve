import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  Harness,
  HarnessCompactContext,
  HarnessCompactionCallRequest,
  HarnessNativeCompaction,
} from "#shared/harness-definition.js";

import { createCompactionHarness, type CompactionHarnessOptions } from "./default.js";

const user = (text: string): EveModelMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): EveModelMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const nativeResult = answer("NATIVE");
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);
const history = [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")];

const run = (harness: Harness, ctx: HarnessCompactContext) =>
  harness.layers[0]!.compact!(ctx, async () => undefined);

function native(compact: HarnessNativeCompaction["compact"] = async () => [nativeResult]) {
  const stub = {
    compact: vi.fn(compact),
    isEnabled: vi.fn(async () => true),
    preserveNativeRecords: vi.fn<HarnessNativeCompaction["preserveNativeRecords"]>(
      async (summarize) => [answer("KEPT"), ...((await summarize(currentCtx!)) ?? [])],
    ),
  };
  let currentCtx: HarnessCompactContext | undefined;
  return {
    bind(ctx: HarnessCompactContext) {
      currentCtx = ctx;
      return stub;
    },
    stub,
  };
}

function context(
  nativeStub: ReturnType<typeof native> | undefined,
  overrides: Partial<HarnessCompactContext> = {},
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
    fixedTokens: 0,
    getHistory: async () => history,
    getInstructions: async () => [],
    getPromptMessages: async () => undefined,
    getTasks: async () => undefined,
    getTools: async () => ({}),
    input: "",
    model: { contextWindowTokens: 100_000, id: "model", provider: "provider" },
    now: new Date(0),
    overflow: false,
    requested: true,
    session: { id: "session" } as never,
    tokens: 100_000,
    turn: null,
    view: {} as never,
    ...overrides,
  };
  if (nativeStub !== undefined) {
    Object.assign(ctx, { native: nativeStub.bind(ctx) });
  }
  return { ctx, requests };
}

describe("createCompactionHarness()", () => {
  it("returns what the model's own compaction keeps, at the configured threshold", async () => {
    const wrapped = native();
    const { ctx, requests } = context(wrapped);

    expect(await run(createCompactionHarness({ threshold: 0.8 }), ctx)).toEqual([nativeResult]);
    expect(wrapped.stub.compact).toHaveBeenCalledWith({ threshold: 0.8 });
    expect(requests).toEqual([]);
  });

  it("defaults the threshold to 0.9", async () => {
    const wrapped = native();

    await run(createCompactionHarness(), context(wrapped).ctx);

    expect(wrapped.stub.compact).toHaveBeenCalledWith({ threshold: 0.9 });
  });

  it("does nothing when the model's compaction finds the history not due", async () => {
    const wrapped = native(async () => undefined);
    const { ctx, requests } = context(wrapped, { overflow: false, requested: false });

    expect(await run(createCompactionHarness(), ctx)).toBeUndefined();
    expect(requests).toEqual([]);
    expect(wrapped.stub.preserveNativeRecords).not.toHaveBeenCalled();
  });

  it("summarizes as text on a model with no compaction of its own", async () => {
    const { ctx, requests } = context(undefined);

    const kept = await run(createCompactionHarness(), ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(kept).toBeDefined();
  });

  it.each([
    ["a model", { model: "openai/gpt-5-mini" }],
    ["instructions", { instructions: "Keep every ticket ID." }],
  ])("summarizes as text when %s is set", async (_name, options) => {
    const wrapped = native();
    const { ctx, requests } = context(wrapped);

    await run(createCompactionHarness(options), ctx);

    expect(wrapped.stub.compact).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("falls back to text, through the model's record keeper, when its compaction fails", async () => {
    const wrapped = native(async () => {
      throw new Error("gateway refused");
    });
    const { ctx, requests } = context(wrapped);

    const kept = await run(createCompactionHarness(), ctx);

    expect(wrapped.stub.preserveNativeRecords).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(kept?.[0]).toEqual(answer("KEPT"));
    expect(JSON.stringify(kept)).toContain("SUMMARY");
  });

  it.each([
    ["requested", { overflow: false, requested: true }],
    ["an overflow retry", { overflow: true, requested: false }],
  ])("summarizes as text when the model's compaction does nothing on %s", async (_name, flags) => {
    const wrapped = native(async () => undefined);
    const { ctx, requests } = context(wrapped, flags);

    const kept = await run(createCompactionHarness(), ctx);

    expect(wrapped.stub.preserveNativeRecords).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(kept)).toContain("SUMMARY");
  });

  it("takes no placement option, so its summary always goes first", () => {
    expectTypeOf<CompactionHarnessOptions>().not.toHaveProperty("placement");
  });

  it("rethrows an abort instead of falling back to text", async () => {
    const controller = new AbortController();
    const wrapped = native(async () => {
      controller.abort();
      throw new Error("aborted");
    });
    const { ctx, requests } = context(wrapped, { abortSignal: controller.signal });

    await expect(run(createCompactionHarness(), ctx)).rejects.toThrow("aborted");
    expect(wrapped.stub.preserveNativeRecords).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("compacts the tail under thresholdTokens even when a preserved native prefix makes tail tokens alone sit below the cap", async () => {
    const preservedPrefix = answer("KEPT");
    const preservedTokens = 32_000;
    const tailTokens = 20_000;
    const stub = {
      compact: vi.fn(async () => undefined),
      isEnabled: vi.fn(async () => true),
      preserveNativeRecords: vi.fn<HarnessNativeCompaction["preserveNativeRecords"]>(
        async (summarize) => {
          const summarized = await summarize({
            ...ctx,
            fixedTokens: ctx.fixedTokens + preservedTokens,
            getHistory: ctx.getHistory,
            tokens: Math.max(0, ctx.tokens - preservedTokens),
          });
          return summarized === undefined ? undefined : [preservedPrefix, ...summarized];
        },
      ),
    };
    const { ctx, requests } = context(undefined, {
      fixedTokens: 0,
      model: {
        contextWindowTokens: 1_000_000,
        id: "anthropic/claude-opus-4-6",
        provider: "gateway",
      },
      overflow: false,
      requested: false,
      tokens: preservedTokens + tailTokens,
    });
    Object.assign(ctx, { native: stub });

    const kept = await run(
      createCompactionHarness({ threshold: 0.9, thresholdTokens: 40_000 }),
      ctx,
    );

    expect(stub.compact).toHaveBeenCalledWith({ threshold: 0.9 });
    expect(stub.preserveNativeRecords).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(kept?.[0]).toEqual(preservedPrefix);
    expect(JSON.stringify(kept)).toContain("SUMMARY");
  });
});
