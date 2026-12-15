// @linux-only: model request preparation and runtime cache keepalive
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { createTestKernel } from "#testing/kernel.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { Batch } from "#harness/session-machine/state.js";
import { batchPendingTaskToolCalls } from "#harness/session-machine/suspended-steps.js";
import { MAX_PROMPT_CACHE_KEEPALIVE_REFRESHES, promptCacheState } from "#kernel/session-state.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { createTask, readTaskTable, writeTaskTable } from "#execution/core/background-tasks.js";
import { refreshPromptCache } from "#execution/session/prompt-cache-keepalive.js";
import { taskWaitTool } from "#tools/provided/task-wait.js";
import { defineJsonSchema } from "#tools/schema.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";

type StreamSpec =
  | {
      readonly kind: "tool";
      readonly callId: string;
      readonly name: string;
      readonly input: string;
    }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "error"; readonly message: string };

function scriptedModel(
  spec: { readonly provider?: string; readonly modelId?: string },
  responses: readonly StreamSpec[],
) {
  const calls: LanguageModelV4CallOptions[] = [];
  let index = 0;
  const model = new MockLanguageModelV4({
    provider: spec.provider ?? "gateway.language-model",
    modelId: spec.modelId ?? "anthropic/claude-sonnet-4-5",
    doStream: async (options) => {
      calls.push(options);
      const next = responses[Math.min(index++, responses.length - 1)]!;
      if (next.kind === "error") {
        throw new Error(next.message);
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (next.kind === "tool") {
              controller.enqueue({
                type: "tool-call",
                toolCallId: next.callId,
                toolName: next.name,
                input: next.input,
              });
            } else {
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({ type: "text-delta", id: "t1", delta: next.text });
              controller.enqueue({ type: "text-end", id: "t1" });
            }
            controller.enqueue({
              type: "finish",
              finishReason: {
                unified: next.kind === "tool" ? "tool-calls" : "stop",
                raw: undefined,
              },
              usage: {
                inputTokens: { total: 10, cacheRead: 8, cacheWrite: 0, noCache: 2 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  });
  return { calls, model };
}

const pauseTool: HarnessToolDefinition = {
  description: "Wait via a non-task_wait durable continuation.",
  inputSchema: defineJsonSchema({
    type: "object",
    properties: { seconds: { type: "number" } },
    required: ["seconds"],
    additionalProperties: false,
  }),
  name: "custom_sleep",
};

function sleepingDriver(wakeAt: number): ContinuationDriver {
  return {
    kind: "custom-sleep",
    start(input) {
      if (input.toolName !== pauseTool.name) return undefined;
      return {
        callId: input.callId,
        kind: "custom-sleep",
        onSteer: "cancel",
        state: { wakeAt },
        version: 1,
        waiting: { wakeAt },
      };
    },
    inspect(_runtime, store) {
      return (store.view().turn.continuations ?? [])
        .filter((entry) => entry.kind === "custom-sleep")
        .map(({ callId, kind, onSteer, version, waiting }) => ({
          callId,
          kind,
          onSteer,
          version,
          ...(waiting !== undefined && { waiting }),
        }));
    },
    async resume(_runtime, store) {
      return { outcome: { kind: "waiting", wakeAt }, session: store.session() };
    },
    async cancel() {},
  };
}

describe("runtime cache keepalive coupled with model state", () => {
  it("records prompt cache state on opt-in and leaves eve__task_wait inputs untouched", async () => {
    const startAt = 1_700_000_000_000;
    const { model } = scriptedModel({}, [
      { kind: "tool", callId: "wait1", name: taskWaitTool.name, input: '{"timeoutSeconds":540}' },
    ]);

    const run = (enabled: boolean, requestOptions?: Record<string, JsonObject>) =>
      createTestKernel({
        agent: {
          ...(requestOptions !== undefined && {
            harness: defineHarness({
              request: async (_ctx, below) => ({
                ...(await below()),
                providerOptions: requestOptions,
              }),
            }),
          }),
          model: {
            id: model.modelId,
            promptCache: { experimentalCacheAwareWaits: enabled },
          },
        },
        now: () => startAt,
        resolveModel: async () => model,
        tools: new Map([[taskWaitTool.name, taskWaitTool]]),
      })(
        { compaction: {}, continuationToken: "http:test", history: [], sessionId: "wait" },
        { message: "Check progress" },
      );

    const enabledResult = await run(true);
    const turnState = enabledResult.session.state?.["eve.harness.turnState"] as
      | { batches: Batch[] }
      | undefined;
    const batches = turnState?.batches ?? [];
    expect(
      batches
        .flatMap(batchPendingTaskToolCalls)
        .map((call) => (call as { timeoutMs?: number }).timeoutMs),
    ).toEqual([540_000]);
    expect(promptCacheState.read(enabledResult.session.state)).toEqual({
      cachedAtMs: startAt,
      modelId: "anthropic/claude-sonnet-4-5",
      prefixMessageCount: 1,
      provider: "anthropic",
      refreshes: 0,
      ttl: "5m",
    });

    const disabledResult = await run(false);
    expect(promptCacheState.read(disabledResult.session.state)).toBeUndefined();

    const cachingOffResult = await run(true, { gateway: { caching: "none" } });
    expect(promptCacheState.read(cachingOffResult.session.state)).toBeUndefined();
  });

  it("refreshes the cached prefix before expiry during non-task_wait durable continuations", async () => {
    let now = 1_700_000_000_000;
    const { calls, model } = scriptedModel({}, [
      { kind: "tool", callId: "s1", name: pauseTool.name, input: '{"seconds":600}' },
      { kind: "text", text: "." },
    ]);

    const step = createTestKernel({
      agent: {
        model: {
          id: model.modelId,
          promptCache: { experimentalCacheAwareWaits: true },
        },
      },
      continuations: [sleepingDriver(now + 600_000)],
      now: () => now,
      resolveModel: async () => model,
      tools: new Map([[pauseTool.name, pauseTool]]),
    });

    const first = await step(
      { compaction: {}, continuationToken: "http:test", history: [], sessionId: "sleep-wait" },
      { message: "Sleep 10 minutes" },
    );
    expect(first.outcome).toEqual({ kind: "waiting", wakeAt: now + 240_000 });
    expect(calls).toHaveLength(1);

    now += 240_000;
    const refreshed = await step(first.session);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.maxOutputTokens).toBe(1);
    expect(refreshed.session.history).toEqual(first.session.history);
    expect(promptCacheState.read(refreshed.session.state)).toMatchObject({
      cachedAtMs: now,
      modelId: "anthropic/claude-sonnet-4-5",
      refreshes: 1,
      ttl: "5m",
    });
    expect(refreshed.outcome).toEqual({ kind: "waiting", wakeAt: now + 240_000 });
  });

  it("refreshes the prefix before the assistant reply during implicit task holds", async () => {
    let now = 1_700_000_000_000;
    const { calls, model } = scriptedModel({}, [
      { kind: "text", text: "Started background work; I will report back." },
      { kind: "text", text: "." },
    ]);
    const created = createTask(readTaskTable(undefined), {
      callId: "bg1",
      kind: "tool",
      name: "worker",
      resumable: false,
      turnId: "turn_0",
    });
    const initial = {
      compaction: {},
      continuationToken: "http:test",
      history: [],
      sessionId: "task-hold",
      ...writeTaskTable({}, created.table),
    };

    const step = createTestKernel({
      agent: {
        model: {
          id: model.modelId,
          promptCache: { experimentalCacheAwareWaits: true },
        },
      },
      now: () => now,
      resolveModel: async () => model,
      tools: new Map(),
    });

    const held = await step(initial, { message: "Kick off the job" });
    expect(held.outcome).toEqual({
      kind: "waiting",
      hold: { kind: "tasks", taskIds: [created.taskId] },
    });
    expect(held.session.history.at(-1)?.role).toBe("assistant");
    expect(promptCacheState.read(held.session.state)?.prefixMessageCount).toBe(
      held.session.history.length - 1,
    );

    now += 240_000;
    const refreshed = await createTestKernel({
      agent: {
        model: {
          id: model.modelId,
          promptCache: { experimentalCacheAwareWaits: true },
        },
      },
      control: refreshPromptCache,
      now: () => now,
      resolveModel: async () => model,
      tools: new Map(),
    })(held.session);

    expect(calls).toHaveLength(2);
    expect(calls[1]!.maxOutputTokens).toBe(1);
    expect(calls[1]!.prompt.at(-1)?.role).not.toBe("assistant");
    expect(refreshed.session.history).toEqual(held.session.history);
    expect(promptCacheState.read(refreshed.session.state)?.refreshes).toBe(1);
  });

  it("skips keepalive and clears state when the model switches mid-session while paused", async () => {
    let now = 1_700_000_000_000;
    let activeModelId = "anthropic/claude-sonnet-4-5";
    const anthropic = scriptedModel({ modelId: "anthropic/claude-sonnet-4-5" }, [
      { kind: "tool", callId: "s1", name: pauseTool.name, input: '{"seconds":600}' },
      { kind: "text", text: "." },
    ]);
    const gemini = scriptedModel({ modelId: "google/gemini-4-neon" }, [
      { kind: "text", text: "." },
    ]);

    const dynamicModelHarness: Harness = defineHarness({
      model: () => ({
        model: activeModelId,
        ...(activeModelId.startsWith("anthropic/") && {
          modelOptions: { promptCache: { experimentalCacheAwareWaits: true } },
        }),
      }),
    });

    const step = createTestKernel({
      agent: {
        harness: dynamicModelHarness,
        model: { id: "anthropic/claude-sonnet-4-5" },
      },
      continuations: [sleepingDriver(now + 600_000)],
      now: () => now,
      resolveModel: async (ref) =>
        ref.id === "google/gemini-4-neon" ? gemini.model : anthropic.model,
      tools: new Map([[pauseTool.name, pauseTool]]),
    });

    const parked = await step(
      { compaction: {}, continuationToken: "http:test", history: [], sessionId: "switch" },
      { message: "Wait 10 minutes" },
    );
    expect(parked.outcome).toEqual({ kind: "waiting", wakeAt: now + 240_000 });
    expect(anthropic.calls).toHaveLength(1);

    activeModelId = "google/gemini-4-neon";
    now += 240_000;
    const afterSwitch = await step(parked.session);

    expect(anthropic.calls).toHaveLength(1);
    expect(gemini.calls).toHaveLength(0);
    expect(promptCacheState.read(afterSwitch.session.state)).toBeUndefined();
    expect(afterSwitch.outcome).toEqual({ kind: "waiting", wakeAt: 1_700_000_000_000 + 600_000 });
  });

  it("stops refreshing after reaching the refresh cap and tolerates keepalive failures", async () => {
    let now = 1_700_000_000_000;
    const { calls, model } = scriptedModel(
      { provider: "anthropic.messages", modelId: "claude-sonnet-4-5" },
      [
        { kind: "tool", callId: "s1", name: pauseTool.name, input: '{"seconds":7200}' },
        { kind: "error", message: "provider transient failure" },
      ],
    );

    const step = createTestKernel({
      agent: {
        model: {
          id: model.modelId,
          promptCache: { anthropic: { ttl: "1h" }, experimentalCacheAwareWaits: true },
        },
      },
      continuations: [sleepingDriver(now + 7_200_000)],
      now: () => now,
      resolveModel: async () => model,
      tools: new Map([[pauseTool.name, pauseTool]]),
    });

    const parked = await step(
      { compaction: {}, continuationToken: "http:test", history: [], sessionId: "cap" },
      { message: "Sleep 2 hours" },
    );
    expect(parked.outcome).toEqual({ kind: "waiting", wakeAt: now + 3_000_000 });
    expect(promptCacheState.read(parked.session.state)?.ttl).toBe("1h");

    const cappedSession = {
      ...parked.session,
      state: promptCacheState.write(parked.session.state, {
        ...promptCacheState.read(parked.session.state)!,
        refreshes: MAX_PROMPT_CACHE_KEEPALIVE_REFRESHES,
      }),
    };
    const afterCap = await step(cappedSession);
    expect(calls).toHaveLength(1);
    expect(afterCap.outcome).toEqual({ kind: "waiting", wakeAt: 1_700_000_000_000 + 7_200_000 });

    now += 3_000_000;
    const afterFailure = await step(parked.session);
    expect(calls).toHaveLength(2);
    expect(promptCacheState.read(afterFailure.session.state)).toBeUndefined();
    expect(afterFailure.outcome).toEqual({
      kind: "waiting",
      wakeAt: 1_700_000_000_000 + 7_200_000,
    });
  });

  it("skips keepalive when reasoning effort or request-stage caching changes mid-session", async () => {
    let now = 1_700_000_000_000;
    let caching: "auto" | "none" = "auto";
    let reasoning: "high" | "low" = "high";
    const { calls, model } = scriptedModel({}, [
      { kind: "tool", callId: "s1", name: pauseTool.name, input: '{"seconds":600}' },
      { kind: "text", text: "." },
    ]);

    const makeStep = () =>
      createTestKernel({
        agent: {
          harness: defineHarness({
            model: () => ({
              model: model.modelId,
              modelOptions: { promptCache: { experimentalCacheAwareWaits: true } },
              reasoning,
            }),
            request: async (_ctx, below) => ({
              ...(await below()),
              providerOptions: { gateway: { caching } },
            }),
          }),
          model: { id: model.modelId },
        },
        continuations: [sleepingDriver(now + 600_000)],
        now: () => now,
        resolveModel: async () => model,
        tools: new Map([[pauseTool.name, pauseTool]]),
      });

    const parked = await makeStep()(
      {
        compaction: {},
        continuationToken: "http:test",
        history: [],
        sessionId: "reasoning-change",
      },
      { message: "Wait 10 minutes" },
    );
    expect(promptCacheState.read(parked.session.state)?.reasoning).toBe("high");
    expect(calls).toHaveLength(1);

    reasoning = "low";
    now += 240_000;
    const afterReasoningChange = await makeStep()(parked.session);
    expect(calls).toHaveLength(1);
    expect(promptCacheState.read(afterReasoningChange.session.state)).toBeUndefined();

    reasoning = "high";
    caching = "none";
    const afterCachingOff = await makeStep()(parked.session);
    expect(calls).toHaveLength(1);
    expect(promptCacheState.read(afterCachingOff.session.state)).toBeUndefined();
  });
});
