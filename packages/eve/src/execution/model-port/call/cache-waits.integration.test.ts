// @linux-only: model request preparation
import { MockLanguageModelV4 } from "ai/test";
import { expect, it } from "vitest";
import { createTestKernel } from "#testing/kernel.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

it("isolates wait advice and the timeout schema to opted-in model requests", async () => {
  for (const enabled of [false, true, false]) {
    const model = new MockLanguageModelV4({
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
    await createTestKernel({
      agent: {
        model: { id: model.modelId, promptCache: { experimentalCacheAwareWaits: enabled } },
      },
      resolveModel: async () => model,
      tools: new Map([[taskWaitTool.name, taskWaitTool]]),
    })(
      { compaction: {}, continuationToken: "http:test", history: [], sessionId: "wait" },
      { message: "Check progress" },
    );
    const [call] = model.doStreamCalls;
    expect(JSON.stringify(call?.prompt).includes("timeoutSeconds=240")).toBe(enabled);
    expect(JSON.stringify(call?.tools).includes("Omit unless waiting")).toBe(!enabled);
    expect(JSON.stringify(call?.tools).includes("Follow the prompt cache guidance")).toBe(enabled);
  }
});
