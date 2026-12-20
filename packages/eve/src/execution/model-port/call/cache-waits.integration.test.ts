// @linux-only: model-coupled prompt-cache context announcements
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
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
import { PROMPT_CACHE_ANNOUNCEMENT_KEY } from "#execution/core/cache-aware-waits.js";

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
            modelOptions: { experimentalCacheAwareWaits: true },
          };
        }
        if (active === "anthropic-1h") {
          return {
            model: "claude-opus-5-5",
            modelOptions: {
              promptCache: { anthropic: { ttl: "1h" } },
              experimentalCacheAwareWaits: true,
            },
          };
        }
        return {
          model: "anthropic/claude-sonnet-4-5",
          modelOptions: { experimentalCacheAwareWaits: true },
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
              experimentalCacheAwareWaits: true,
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
            experimentalCacheAwareWaits: true,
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
          experimentalCacheAwareWaits: true,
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
