// @linux-only: model request preparation
import { MockLanguageModelV4 } from "ai/test";
import { expect, it } from "vitest";
import { createTestKernel } from "#testing/kernel.js";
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

async function firstCall(enabled: boolean, tools: Map<string, typeof taskWaitTool>) {
  const model = mockModel();
  await createTestKernel({
    agent: {
      model: { id: model.modelId, promptCache: { experimentalCacheAwareWaits: enabled } },
    },
    resolveModel: async () => model,
    tools,
  })(
    { compaction: {}, continuationToken: "http:test", history: [], sessionId: "wait" },
    { message: "Check progress" },
  );
  return model.doStreamCalls[0];
}

it("isolates wait advice and the timeout schema to opted-in model requests", async () => {
  for (const enabled of [false, true, false]) {
    const call = await firstCall(enabled, new Map([[taskWaitTool.name, taskWaitTool]]));
    expect(JSON.stringify(call?.prompt).includes("timeoutSeconds=240")).toBe(enabled);
    expect(JSON.stringify(call?.tools).includes("Omit unless waiting")).toBe(!enabled);
    expect(JSON.stringify(call?.tools).includes("Follow the prompt cache guidance")).toBe(enabled);
  }
});

it("omits wait advice when the request does not offer the task wait tool", async () => {
  const call = await firstCall(true, new Map());
  expect(JSON.stringify(call?.tools ?? []).includes(taskWaitTool.name)).toBe(false);
  expect(JSON.stringify(call?.prompt).includes("timeoutSeconds=240")).toBe(false);
});
