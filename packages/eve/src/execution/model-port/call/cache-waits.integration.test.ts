// @linux-only: model-coupled prompt-cache context announcements
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { resolveEveDynamicModel } from "#compiler/stack/compiled-stack.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { HistoryStateKey } from "#context/keys.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { Batch } from "#harness/session-machine/state.js";
import { batchPendingTaskToolCalls } from "#harness/session-machine/suspended-steps.js";
import type { HarnessSession } from "#harness/types.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { createTestKernel } from "#testing/kernel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";
import { PROMPT_CACHE_ANNOUNCEMENT_KEY } from "#runtime/agent/cache-aware-waits.js";
import type { CompiledBundle } from "#runtime/sessions/session-agent-key.js";

function mockModel(
  spec: {
    readonly fail?: boolean;
    readonly modelId?: string;
    readonly provider?: string;
    readonly toolCall?: { readonly callId: string; readonly input: string; readonly name: string };
  } = {},
) {
  const prompts: LanguageModelV4CallOptions["prompt"][] = [];
  const model = new MockLanguageModelV4({
    provider: spec.provider ?? "gateway.language-model",
    modelId: spec.modelId ?? "anthropic/claude-sonnet-4-5",
    doStream: async (options) => {
      prompts.push(options.prompt);
      if (spec.fail) throw new Error("primary failed");
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (spec.toolCall !== undefined) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: spec.toolCall.callId,
                toolName: spec.toolCall.name,
                input: spec.toolCall.input,
              });
            } else {
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({ type: "text-delta", id: "t1", delta: "ok" });
              controller.enqueue({ type: "text-end", id: "t1" });
            }
            controller.enqueue({
              type: "finish",
              finishReason: {
                unified: spec.toolCall !== undefined ? "tool-calls" : "stop",
                raw: undefined,
              },
              usage: {
                inputTokens: { total: 10, cacheRead: 0, cacheWrite: 0, noCache: 10 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  });
  return { model, prompts };
}

function userTexts(prompt: LanguageModelV4CallOptions["prompt"]): string[] {
  return prompt
    .filter((message) => message.role === "user")
    .map((message) =>
      message.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim(),
    );
}

function systemTexts(prompt: LanguageModelV4CallOptions["prompt"]): string[] {
  return prompt
    .filter((message) => message.role === "system")
    .map((message) => (typeof message.content === "string" ? message.content : ""));
}

describe("model-coupled prompt-cache context announcements", () => {
  it("emits user-scoped context messages on mid-session model changes without touching system prompts", async () => {
    const anthropic5m = mockModel({ modelId: "anthropic/claude-sonnet-4-5" });
    const gemini = mockModel({ modelId: "google/gemini-4-neon" });
    const anthropic1h = mockModel({
      modelId: "claude-opus-5-5",
      provider: "anthropic.messages",
    });

    let active: "anthropic-5m" | "gemini" | "anthropic-1h" = "anthropic-5m";
    const dynamicModel: Harness = defineHarness({
      model: () => {
        if (active === "gemini") {
          return {
            model: "google/gemini-4-neon",
            modelOptions: { promptCache: { experimentalCacheAwareWaits: true } },
          };
        }
        if (active === "anthropic-1h") {
          return {
            model: "claude-opus-5-5",
            modelOptions: {
              promptCache: { anthropic: { ttl: "1h" }, experimentalCacheAwareWaits: true },
            },
          };
        }
        return {
          model: "anthropic/claude-sonnet-4-5",
          modelOptions: { promptCache: { experimentalCacheAwareWaits: true } },
        };
      },
    });

    const ctx = new ContextContainer();
    const runTurn = async (session: HarnessSession, message: string) =>
      await contextStorage.run(ctx, () =>
        createTestKernel({
          agent: {
            harness: dynamicModel,
            instructions: "Base rules.",
            model: { id: "anthropic/claude-sonnet-4-5" },
          },
          ctx,
          handleEvent: async (publication) => {
            foldPublication(ctx, publication);
          },
          resolveModel: async (ref) => {
            if (ref.id === "google/gemini-4-neon") return gemini.model;
            if (ref.id === "claude-opus-5-5") return anthropic1h.model;
            return anthropic5m.model;
          },
          tools: new Map(),
        })(session, { message }),
      );

    let session: HarnessSession = {
      compaction: {},
      continuationToken: "http:test",
      history: [],
      sessionId: "model-switch",
    };

    session = (await runTurn(session, "Turn 1")).session;
    expect(systemTexts(anthropic5m.prompts[0]!)).toEqual(["Base rules."]);
    expect(userTexts(anthropic5m.prompts[0]!)).toEqual([expect.stringContaining("~5m"), "Turn 1"]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("5m");

    session = (await runTurn(session, "Turn 2")).session;
    expect(userTexts(anthropic5m.prompts[1]!)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
    ]);

    active = "gemini";
    session = (await runTurn(session, "Turn 3")).session;
    expect(userTexts(gemini.prompts[0]!)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
    ]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("");

    session = (await runTurn(session, "Turn 4")).session;
    expect(userTexts(gemini.prompts[1]!)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
      "Turn 4",
    ]);

    active = "anthropic-1h";
    session = (await runTurn(session, "Turn 5")).session;
    expect(userTexts(anthropic1h.prompts[0]!)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      "Turn 2",
      expect.stringContaining("no longer uses the 5m wait budget"),
      "Turn 3",
      "Turn 4",
      expect.stringContaining("~1h"),
      "Turn 5",
    ]);
    expect(ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY]).toBe("1h");
  });

  it("announces explicit OpenAI cache lifetimes across mid-session model changes", async () => {
    const anthropic = mockModel({ modelId: "anthropic/claude-sonnet-4-5" });
    const openai30m = mockModel({ modelId: "openai/gpt-5.6" });
    const openai24h = mockModel({ modelId: "openai/gpt-5.5" });
    const openaiImplicit = mockModel({ modelId: "openai/gpt-5.4" });
    const anthropic1h = mockModel({ modelId: "claude-opus-5-5", provider: "anthropic.messages" });
    const waits = { experimentalCacheAwareWaits: true };
    const ttl30m: Record<string, JsonObject> = { openai: { promptCacheOptions: { ttl: "30m" } } };
    const retention24h: Record<string, JsonObject> = { openai: { promptCacheRetention: "24h" } };

    let active = "anthropic";
    const harness: Harness = defineHarness({
      model: () => {
        switch (active) {
          case "openai-30m":
            return {
              model: "openai/gpt-5.6",
              modelOptions: {
                promptCache: waits,
                providerOptions: ttl30m,
              },
            };
          case "openai-24h":
            return {
              model: "openai/gpt-5.5",
              modelOptions: {
                promptCache: waits,
                providerOptions: retention24h,
              },
            };
          case "openai-implicit":
            return { model: "openai/gpt-5.4", modelOptions: { promptCache: waits } };
          case "anthropic-1h":
            return {
              model: "claude-opus-5-5",
              modelOptions: { promptCache: { anthropic: { ttl: "1h" }, ...waits } },
            };
          default:
            return { model: "anthropic/claude-sonnet-4-5", modelOptions: { promptCache: waits } };
        }
      },
    });

    const ctx = new ContextContainer();
    const runTurn = async (session: HarnessSession, message: string) =>
      await contextStorage.run(ctx, () =>
        createTestKernel({
          agent: {
            harness,
            instructions: "Base rules.",
            model: { id: "anthropic/claude-sonnet-4-5" },
          },
          ctx,
          handleEvent: async (publication) => {
            foldPublication(ctx, publication);
          },
          resolveModel: async (ref) =>
            ({
              "openai/gpt-5.6": openai30m,
              "openai/gpt-5.5": openai24h,
              "openai/gpt-5.4": openaiImplicit,
              "claude-opus-5-5": anthropic1h,
            })[ref.id]?.model ?? anthropic.model,
          tools: new Map(),
        })(session, { message }),
      );
    const announced = () =>
      ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY];

    let session: HarnessSession = {
      compaction: {},
      continuationToken: "http:test",
      history: [],
      sessionId: "openai-switch",
    };
    session = (await runTurn(session, "Turn 1")).session;
    expect(announced()).toBe("5m");

    active = "openai-30m";
    session = (await runTurn(session, "Turn 2")).session;
    expect(systemTexts(openai30m.prompts[0]!)).toEqual(["Base rules."]);
    expect(userTexts(openai30m.prompts[0]!)).toEqual([
      expect.stringContaining("~5m"),
      "Turn 1",
      expect.stringContaining("~30m"),
      "Turn 2",
    ]);
    expect(userTexts(openai30m.prompts[0]!)[2]).toContain("<=1500s");
    expect(announced()).toBe("30m");

    active = "openai-24h";
    session = (await runTurn(session, "Turn 3")).session;
    expect(userTexts(openai24h.prompts[0]!).at(-2)).toContain("<=72000s");
    expect(announced()).toBe("24h");

    active = "openai-implicit";
    session = (await runTurn(session, "Turn 4")).session;
    expect(userTexts(openaiImplicit.prompts[0]!).at(-2)).toContain(
      "no longer uses the 24h wait budget",
    );
    expect(announced()).toBe("");

    active = "anthropic-1h";
    session = (await runTurn(session, "Turn 5")).session;
    expect(userTexts(anthropic1h.prompts[0]!).at(-2)).toContain("<=3000s");
    expect(announced()).toBe("1h");
  });

  it("runs non-Anthropic Gateway selections through the compiled dynamic model guard", async () => {
    const bundle: Pick<CompiledBundle, "modelMetadata"> = {
      modelMetadata: async () => {
        throw new Error("model metadata is not needed with an explicit context window");
      },
    };
    const waits = { experimentalCacheAwareWaits: true };
    const select = (model: string, providerOptions?: Record<string, JsonObject>) =>
      resolveEveDynamicModel(
        {
          model,
          modelContextWindowTokens: 1_000_000,
          modelOptions: { promptCache: waits, ...(providerOptions && { providerOptions }) },
        },
        bundle,
      );
    const announcedAfter = async (
      model: string,
      providerOptions?: Record<string, JsonObject>,
    ): Promise<unknown> => {
      const { choice } = await select(model, providerOptions);
      const mock = mockModel({ modelId: model });
      const ctx = new ContextContainer();
      await contextStorage.run(ctx, () =>
        createTestKernel({
          agent: { instructions: "Base rules.", model: choice.reference },
          ctx,
          handleEvent: async (publication) => {
            foldPublication(ctx, publication);
          },
          resolveModel: async () => mock.model,
          tools: new Map(),
        })(
          { compaction: {}, continuationToken: "http:test", history: [], sessionId: model },
          { message: "Turn 1" },
        ),
      );
      return ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY];
    };

    await expect(announcedAfter("google/gemini-4-neon")).resolves.toBeUndefined();
    await expect(
      announcedAfter("google/gemini-4-neon", { openai: { promptCacheRetention: "24h" } }),
    ).resolves.toBeUndefined();
    await expect(
      announcedAfter("openai/gpt-5.5", { openai: { promptCacheRetention: "24h" } }),
    ).resolves.toBe("24h");
    await expect(
      announcedAfter("openai/gpt-6-sol", { openai: { promptCacheRetention: "24h" } }),
    ).resolves.toBeUndefined();
    await expect(
      resolveEveDynamicModel(
        {
          model: "google/gemini-4-neon",
          modelContextWindowTokens: 1_000_000,
          modelOptions: { promptCache: { anthropic: { ttl: "1h" } } },
        },
        bundle,
      ),
    ).rejects.toThrow("promptCache.anthropic");
  });

  it("respects request-stage gateway caching overrides", async () => {
    const run = async (input: {
      readonly referenceOptions?: Record<string, JsonObject>;
      readonly requestOptions?: Record<string, JsonObject>;
    }) => {
      const anthropic = mockModel();
      const ctx = new ContextContainer();
      await contextStorage.run(ctx, () =>
        createTestKernel({
          agent: {
            ...(input.requestOptions !== undefined && {
              harness: defineHarness({
                request: async (_ctx, below) => ({
                  ...(await below()),
                  providerOptions: input.requestOptions,
                }),
              }),
            }),
            model: {
              id: anthropic.model.modelId,
              promptCache: { experimentalCacheAwareWaits: true },
              ...(input.referenceOptions !== undefined && {
                providerOptions: input.referenceOptions,
              }),
            },
          },
          ctx,
          handleEvent: async (publication) => {
            foldPublication(ctx, publication);
          },
          resolveModel: async () => anthropic.model,
          tools: new Map(),
        })(
          { compaction: {}, continuationToken: "http:test", history: [], sessionId: "req-stage" },
          { message: "Check" },
        ),
      );
      return {
        announced: ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY],
        users: userTexts(anthropic.prompts[0]!),
      };
    };

    expect(await run({ requestOptions: { gateway: { caching: "none" } } })).toEqual({
      announced: undefined,
      users: ["Check"],
    });

    expect(
      await run({
        referenceOptions: { gateway: { caching: "none" } },
        requestOptions: { gateway: { caching: "auto" } },
      }),
    ).toEqual({
      announced: "5m",
      users: [expect.stringContaining("240s"), "Check"],
    });
  });

  it("drops the Anthropic announcement when a call-stage fallback switches models mid-step", async () => {
    const primary = mockModel({ fail: true, modelId: "anthropic/claude-sonnet-4-5" });
    const fallback = mockModel({ modelId: "openai/gpt-5" });
    const ctx = new ContextContainer();

    await contextStorage.run(ctx, () =>
      createTestKernel({
        agent: {
          harness: defineHarness({
            call: async (_ctx, below) => {
              try {
                return await below();
              } catch {
                return await below({ model: "openai/gpt-5" });
              }
            },
          }),
          model: {
            id: "anthropic/claude-sonnet-4-5",
            promptCache: { experimentalCacheAwareWaits: true },
          },
        },
        ctx,
        handleEvent: async (publication) => {
          foldPublication(ctx, publication);
        },
        resolveModel: async (ref) => (ref.id === "openai/gpt-5" ? fallback.model : primary.model),
        tools: new Map(),
      })(
        { compaction: {}, continuationToken: "http:test", history: [], sessionId: "fallback" },
        { message: "Hello" },
      ),
    );

    expect(userTexts(fallback.prompts[0]!)).toEqual(["Hello"]);
    expect(
      ctx.get(HistoryStateKey)?.announcements?.[PROMPT_CACHE_ANNOUNCEMENT_KEY],
    ).toBeUndefined();
  });

  it("leaves eve__task_wait inputs and timers unchanged", async () => {
    const anthropic = mockModel({
      toolCall: { callId: "wait1", input: '{"timeoutSeconds":540}', name: taskWaitTool.name },
    });
    const result = await createTestKernel({
      agent: {
        model: {
          id: anthropic.model.modelId,
          promptCache: { experimentalCacheAwareWaits: true },
        },
      },
      resolveModel: async () => anthropic.model,
      tools: new Map([[taskWaitTool.name, taskWaitTool]]),
    })(
      { compaction: {}, continuationToken: "http:test", history: [], sessionId: "wait-untouched" },
      { message: "Wait" },
    );

    const turnState = result.session.state?.["eve.harness.turnState"] as
      | { batches: Batch[] }
      | undefined;
    expect(
      (turnState?.batches ?? [])
        .flatMap(batchPendingTaskToolCalls)
        .map((call) => (call as { timeoutMs?: number }).timeoutMs),
    ).toEqual([540_000]);
    expect(userTexts(anthropic.prompts[0]!)).toEqual([expect.stringContaining("240s"), "Wait"]);
  });
});
