// @linux-only: model request preparation
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { ContextContainer, contextStorage } from "#context/container.js";
import { foldingHandler } from "#testing/session-machine.js";
import { createTestKernel } from "#testing/kernel.js";
import { fresh, turn } from "#testing/openai-responses.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { JsonObject } from "#shared/json.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

function mockModel() {
  return new MockLanguageModelV4({
    provider: "gateway.language-model",
    modelId: "anthropic/claude-sonnet-4-5",
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: 10, cacheRead: 0, cacheWrite: 0, noCache: 10 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  });
}

type Gateway = Record<string, JsonObject>;

function sent(call: { prompt: unknown; tools?: unknown } | undefined) {
  const tools = JSON.stringify(call?.tools ?? []);
  return {
    advice: JSON.stringify(call?.prompt).includes("timeoutSeconds=240"),
    awareSchema: tools.includes("Follow the prompt cache guidance"),
    plainSchema: tools.includes("Omit unless waiting"),
  };
}

const ADVISED = { advice: true, awareSchema: true, plainSchema: false };
const PLAIN = { advice: false, awareSchema: false, plainSchema: true };

async function firstCall(input: {
  readonly enabled: boolean;
  readonly referenceOptions?: Gateway;
  readonly requestOptions?: Gateway;
  readonly withWait?: boolean;
}) {
  const model = mockModel();
  await createTestKernel({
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
        id: model.modelId,
        promptCache: { experimentalCacheAwareWaits: input.enabled },
        ...(input.referenceOptions !== undefined && { providerOptions: input.referenceOptions }),
      },
    },
    resolveModel: async () => model,
    tools: input.withWait === false ? new Map() : new Map([[taskWaitTool.name, taskWaitTool]]),
  })(
    { compaction: {}, continuationToken: "http:test", history: [], sessionId: "wait" },
    { message: "Check progress" },
  );
  return model.doStreamCalls[0];
}

describe("cache-aware waits in model requests", () => {
  it("isolates wait advice and the timeout schema to opted-in model requests", async () => {
    for (const enabled of [false, true, false]) {
      expect(sent(await firstCall({ enabled }))).toEqual(enabled ? ADVISED : PLAIN);
    }
  });

  it("omits wait advice when the request does not offer the task wait tool", async () => {
    const call = await firstCall({ enabled: true, withWait: false });
    expect(sent(call)).toEqual({ advice: false, awareSchema: false, plainSchema: false });
  });

  it("follows the reference's gateway caching", async () => {
    expect(
      sent(await firstCall({ enabled: true, referenceOptions: { gateway: { caching: "none" } } })),
    ).toEqual(PLAIN);
  });

  it("drops the advice and the schema reference when the request stage turns auto caching off", async () => {
    const call = await firstCall({
      enabled: true,
      requestOptions: { gateway: { caching: "none" } },
    });
    expect(sent(call)).toEqual(PLAIN);
  });

  it("adds the advice and the schema reference when the request stage turns auto caching on", async () => {
    const call = await firstCall({
      enabled: true,
      referenceOptions: { gateway: { caching: "none" } },
      requestOptions: { gateway: { caching: "auto" } },
    });
    expect(sent(call)).toEqual(ADVISED);
  });
});

describe("cache-aware waits in compaction calls", () => {
  function strategy(promptCache: "turn" | undefined): CompactionStrategy {
    let done = false;
    return async (ctx) => {
      if (done) return undefined;
      done = true;
      await ctx.call({
        messages: ctx.history.slice(-1),
        ...(promptCache !== undefined && { promptCache }),
        tools: "turn",
      });
      return ctx.history.slice(-1);
    };
  }

  async function compactionCall(input: {
    readonly promptCache: "turn" | undefined;
    readonly referenceOptions?: Gateway;
    readonly standalone: boolean;
  }) {
    const model = mockModel();
    const kernel = createTestKernel({
      ...(input.standalone && { compactOnly: true }),
      agent: {
        compactionStrategy: strategy(input.promptCache),
        model: {
          contextWindowTokens: 4_000,
          id: model.modelId,
          promptCache: { experimentalCacheAwareWaits: true },
          ...(input.referenceOptions !== undefined && { providerOptions: input.referenceOptions }),
        },
        thresholdPercent: 1,
      },
      handleEvent: foldingHandler(),
      resolveModel: async () => model,
      tools: new Map([[taskWaitTool.name, taskWaitTool]]),
    });
    const session = {
      ...fresh(),
      history: [
        { content: "Check progress", kind: "user", role: "user" },
        { content: [{ text: "Looking.", type: "text" }], role: "assistant" },
      ],
    } as ReturnType<typeof fresh>;
    await contextStorage.run(new ContextContainer(), async () => {
      if (input.standalone) await kernel(session, {});
      else await turn(kernel, session, "Check progress again");
    });
    return model.doStreamCalls[0];
  }

  for (const standalone of [false, true]) {
    const where = standalone ? "standalone" : "in-turn";
    it(`${where}: a call sharing the turn's cache without explicit auto caching sends none and carries no advice`, async () => {
      const call = await compactionCall({ promptCache: "turn", standalone });
      expect((call?.providerOptions as Gateway | undefined)?.gateway?.caching).toBeUndefined();
      expect(sent(call)).toEqual(PLAIN);
    });
    it(`${where}: a call sharing the turn's cache with explicit auto caching carries the advice with the aware schema`, async () => {
      const call = await compactionCall({
        promptCache: "turn",
        referenceOptions: { gateway: { caching: "auto" } },
        standalone,
      });
      expect((call?.providerOptions as Gateway | undefined)?.gateway?.caching).toBe("auto");
      expect(sent(call)).toEqual(ADVISED);
    });
    it(`${where}: a call with caching off carries neither the advice nor the aware schema`, async () => {
      const call = await compactionCall({
        promptCache: undefined,
        referenceOptions: { gateway: { caching: "auto" } },
        standalone,
      });
      expect(sent(call)).toEqual(PLAIN);
    });
  }
});
