// @linux-only: model request preparation
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { createTestKernel } from "#testing/kernel.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";

function mockModel() {
  let calls = 0;
  return new MockLanguageModelV4({
    provider: "gateway.language-model",
    modelId: "anthropic/claude-sonnet-4-5",
    doStream: async () => {
      const waits = calls++ === 0;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (waits) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "wait1",
                toolName: taskWaitTool.name,
                input: JSON.stringify({ timeoutSeconds: 540 }),
              });
            }
            controller.enqueue({
              type: "finish",
              finishReason: { unified: waits ? "tool-calls" : "stop", raw: undefined },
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
}

type Gateway = Record<string, JsonObject>;

function sent(result: unknown) {
  return { timeout: /"timeoutSeconds":(\d+)/.exec(JSON.stringify(result))?.[1] };
}

const CAPPED = { timeout: "240" };
const AS_ASKED = { timeout: "540" };

async function firstCall(input: {
  readonly enabled: boolean;
  readonly referenceOptions?: Gateway;
  readonly requestOptions?: Gateway;
  readonly withWait?: boolean;
}) {
  const model = mockModel();
  const result = await createTestKernel({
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
  return result;
}

describe("cache-aware waits in model requests", () => {
  it("isolates the wait description to opted-in model requests", async () => {
    for (const enabled of [false, true, false]) {
      expect(sent(await firstCall({ enabled }))).toEqual(enabled ? CAPPED : AS_ASKED);
    }
  });

  it("omits wait advice when the request does not offer the task wait tool", async () => {
    const call = await firstCall({ enabled: true, withWait: false });
    expect(sent(call)).toEqual(AS_ASKED);
  });

  it("follows the reference's gateway caching", async () => {
    expect(
      sent(await firstCall({ enabled: true, referenceOptions: { gateway: { caching: "none" } } })),
    ).toEqual(AS_ASKED);
  });

  it("drops the advice when the request stage turns auto caching off", async () => {
    const call = await firstCall({
      enabled: true,
      requestOptions: { gateway: { caching: "none" } },
    });
    expect(sent(call)).toEqual(AS_ASKED);
  });

  it("adds the advice when the request stage turns auto caching on", async () => {
    const call = await firstCall({
      enabled: true,
      referenceOptions: { gateway: { caching: "none" } },
      requestOptions: { gateway: { caching: "auto" } },
    });
    expect(sent(call)).toEqual(CAPPED);
  });
});
