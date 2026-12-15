// @linux-only: model request preparation
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { ContextContainer, contextStorage } from "#context/container.js";
import { foldingHandler } from "#testing/session-machine.js";
import { createTestKernel } from "#testing/kernel.js";
import { fresh, turn } from "#testing/openai-responses.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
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

function sent(call: { tools?: unknown } | undefined) {
  return { advice: (JSON.stringify(call?.tools) ?? "").includes("timeoutSeconds<=240") };
}

const ADVISED = { advice: true };
const PLAIN = { advice: false };

async function firstCall(input: { readonly enabled: boolean; readonly withWait?: boolean }) {
  const model = mockModel();
  await createTestKernel({
    agent: {
      model: { id: model.modelId, promptCache: { experimentalCacheAwareWaits: input.enabled } },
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
  it("isolates wait advice to opted-in model requests", async () => {
    for (const enabled of [false, true, false]) {
      expect(sent(await firstCall({ enabled }))).toEqual(enabled ? ADVISED : PLAIN);
    }
  });

  it("omits wait advice when the request does not offer the task wait tool", async () => {
    const call = await firstCall({ enabled: true, withWait: false });
    expect(sent(call)).toEqual(PLAIN);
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
    it(`${where}: a call sharing the turn's cache carries the advice`, async () => {
      expect(sent(await compactionCall({ promptCache: "turn", standalone }))).toEqual(ADVISED);
    });
    it(`${where}: a call that does not share the turn's cache carries no advice`, async () => {
      expect(sent(await compactionCall({ promptCache: undefined, standalone }))).toEqual(PLAIN);
    });
  }
});
