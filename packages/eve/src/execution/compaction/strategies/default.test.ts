import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  type CompactionCallRequest,
  type CompactionContext,
  type NativeCompaction,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import { defaultCompaction, type DefaultCompactionOptions } from "./default.js";

const user = (text: string): StoredHistoryMessage => ({
  content: text,
  kind: "user",
  role: "user",
});
const answer = (text: string): StoredHistoryMessage => ({
  content: [{ text, type: "text" }],
  role: "assistant",
});
const nativeResult = answer("NATIVE");
const filler = "Alice reviewed the quarterly numbers. ".repeat(400);
const history = [user("First."), answer(filler), user("Second."), answer(filler), user("Now.")];

function native(compact: NativeCompaction["compact"] = async () => [nativeResult]) {
  const stub = {
    compact: vi.fn(compact),
    keepRecord: vi.fn<NativeCompaction["keepRecord"]>((summarize) => async (ctx) => [
      answer("KEPT"),
      ...((await summarize(ctx)) ?? []),
    ]),
  };
  return stub;
}

function context(
  nativeCompaction: NativeCompaction | undefined,
  overrides: Partial<CompactionContext> = {},
) {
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
      history,
      model: { contextWindowTokens: 100_000, modelId: "model", provider: "provider" },
      overflow: false,
      requested: true,
      session: { id: "session" },
      tokens: 100_000,
      ...overrides,
    },
    { recompacting: false, ...(nativeCompaction !== undefined && { nativeCompaction }) },
  );
  return { ctx, requests };
}

describe("defaultCompaction()", () => {
  it("returns what the model's own compaction keeps, at the configured threshold", async () => {
    const stub = native();
    const { ctx, requests } = context(stub);

    expect(await defaultCompaction({ threshold: 0.8 })(ctx)).toEqual([nativeResult]);
    expect(stub.compact).toHaveBeenCalledWith(ctx, 0.8);
    expect(requests).toEqual([]);
  });

  it("defaults the threshold to 0.9", async () => {
    const stub = native();

    await defaultCompaction()(context(stub).ctx);

    expect(stub.compact.mock.calls[0]?.[1]).toBe(0.9);
  });

  it("does nothing when the model's compaction finds the history not due", async () => {
    const stub = native(async () => undefined);
    const { ctx, requests } = context(stub, { overflow: false, requested: false });

    expect(await defaultCompaction()(ctx)).toBeUndefined();
    expect(requests).toEqual([]);
    expect(stub.keepRecord).not.toHaveBeenCalled();
  });

  it("summarizes as text on a model with no compaction of its own", async () => {
    const { ctx, requests } = context(undefined);

    const kept = await defaultCompaction()(ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    expect(kept).toBeDefined();
  });

  it.each([
    ["a model", { model: "openai/gpt-5-mini" }],
    ["instructions", { instructions: "Keep every ticket ID." }],
  ])("summarizes as text when %s is set", async (_name, options) => {
    const stub = native();
    const { ctx, requests } = context(stub);

    await defaultCompaction(options)(ctx);

    expect(stub.compact).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("falls back to text, through the model's record keeper, when its compaction fails", async () => {
    const stub = native(async () => {
      throw new Error("gateway refused");
    });
    const { ctx, requests } = context(stub);

    const kept = await defaultCompaction()(ctx);

    expect(stub.keepRecord).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(kept?.[0]).toEqual(answer("KEPT"));
    expect(JSON.stringify(kept)).toContain("SUMMARY");
  });

  it.each([
    ["requested", { overflow: false, requested: true }],
    ["an overflow retry", { overflow: true, requested: false }],
  ])("summarizes as text when the model's compaction does nothing on %s", async (_name, flags) => {
    const stub = native(async () => undefined);
    const { ctx, requests } = context(stub, flags);

    const kept = await defaultCompaction()(ctx);

    expect(stub.keepRecord).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(kept)).toContain("SUMMARY");
  });

  it("takes no placement option, so its summary always goes first", () => {
    expectTypeOf<DefaultCompactionOptions>().not.toHaveProperty("placement");
  });

  it("rethrows an abort instead of falling back to text", async () => {
    const controller = new AbortController();
    const stub = native(async () => {
      controller.abort();
      throw new Error("aborted");
    });
    const { ctx, requests } = context(stub, { abortSignal: controller.signal });

    await expect(defaultCompaction()(ctx)).rejects.toThrow("aborted");
    expect(stub.keepRecord).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});
