import { createInstrumentationHooks as createUnboundInstrumentationHooks } from "#instrumentation/hooks.js";
import { instrumentationScope } from "#instrumentation/scope.js";
import { describe, expect, it, vi } from "vitest";

import { createAiSdkHookBridge } from "#instrumentation/ai-sdk-hook-bridge.js";
import {
  attemptIdempotencyKey,
  modelCallIdempotencyKey,
  toolCallIdempotencyKey,
  type InstrumentationScope,
  type InstrumentationModelCallStartedEvent,
  type InstrumentationModelCallTerminalEvent,
  type InstrumentationProviderDefinition,
  type InstrumentationModelCallCompletedEvent,
  type InstrumentationModelStartedEvent,
  type InstrumentationContextRunner,
} from "#instrumentation/lifecycle.js";
import { captureLogRecords } from "#testing/log-records.js";

const scope: InstrumentationScope = instrumentationScope(
  {
    runId: "turn-1:step-0:attempt-0",
    attempt: 0,
    sessionId: "session-1",
    turnId: "turn-1",
  },
  0,
);

const traceContext = (audience: "public" | "private" | "unknown" = "unknown") => ({
  agentName: "test-agent",
  audience,
  channel: { kind: "http" as const },
  environment: "production" as const,
  principalType: "anonymous",
});

const contentTracePolicy = () => ({ emit: true, recordInputs: true, recordOutputs: true }) as const;

function createInstrumentationHooks(
  ...args: Parameters<typeof createUnboundInstrumentationHooks>
): ReturnType<typeof createUnboundInstrumentationHooks> {
  return createUnboundInstrumentationHooks(...args).forTrace!(traceContext());
}

describe("createAiSdkHookBridge", () => {
  it("does not publish when a bridge is not bound to a trace", async () => {
    const started = vi.fn();
    const hooks = createUnboundInstrumentationHooks([
      { events: { "model.call.started": started }, name: "default-policy" },
    ]);
    const bridge = createAiSdkHookBridge({ ...scope, channelAudience: "public" }, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      {
        callId: "call-1",
        instructions: "private instructions",
        messages: [{ content: "private message", role: "user" }],
        modelId: "model",
        provider: "test",
      },
    ]);

    expect(started).not.toHaveBeenCalled();
  });

  it("publishes normalized model lifecycle to every provider", async () => {
    const calls: string[] = [];
    const startedEvents: InstrumentationModelCallStartedEvent[] = [];
    const tools = [{ inputSchema: { type: "object" }, name: "get_weather" }];
    const provider = (name: string): InstrumentationProviderDefinition => {
      const states = new Map<string, string>();
      return {
        events: {
          "model.call.started"(event) {
            calls.push(`${name}:started:${event.idempotencyKey}`);
            startedEvents.push(event);
            states.set(event.idempotencyKey, `${name}-state`);
          },
          "model.call.settled"(event) {
            calls.push(
              `${name}:completed:${event.idempotencyKey}:${String(states.get(event.idempotencyKey))}`,
            );
          },
        },
        name,
        tracePolicy: contentTracePolicy,
      };
    };
    const hooks = createInstrumentationHooks([provider("a"), provider("b")]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    const id = modelCallIdempotencyKey(scope, 0, 0);
    expect(calls).toEqual([
      `a:started:${id}`,
      `b:started:${id}`,
      `a:completed:${id}:a-state`,
      `b:completed:${id}:b-state`,
    ]);
    expect(startedEvents).toHaveLength(2);
    expect(startedEvents[0]?.input?.tools).toEqual(tools);
    expect(startedEvents[0]?.input?.tools).not.toBe(tools);
    expect(Object.isFrozen(startedEvents[0]?.input?.tools)).toBe(true);
  });

  it("gives provider retries distinct identities and terminalizes failed calls", async () => {
    const started: InstrumentationModelCallStartedEvent[] = [];
    const terminal: InstrumentationModelCallTerminalEvent[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: {
          "model.call.settled": (event) => void terminal.push(event),

          "model.call.started": (event) => void started.push(event),
        },
        name: "retry",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);
    const call = {
      callId: "call-1",
      messages: [],
      modelId: "model",
      provider: "test",
      tools: undefined,
    };
    await Reflect.apply(bridge.onStepStart!, bridge, [{ callId: "stream-1", stepNumber: 0 }]);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [call]);
    const retryableError = new Error("provider request failed");
    await expect(
      bridge.executeLanguageModelCall!({
        callId: "call-1",
        execute: async () => {
          throw retryableError;
        },
      }),
    ).rejects.toBe(retryableError);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [call]);
    await bridge.executeLanguageModelCall!({
      callId: "call-1",
      execute: async () => "stream",
    });
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    expect(started.map((event) => event.idempotencyKey)).toEqual([
      modelCallIdempotencyKey(scope, 0, 0),
      modelCallIdempotencyKey(scope, 0, 1),
    ]);
    expect(terminal).toMatchObject([
      {
        outcome: "failed",
        error: retryableError,
        idempotencyKey: modelCallIdempotencyKey(scope, 0, 0),
        type: "model.call.settled",
      },
      {
        outcome: "completed",
        finishReason: "stop",
        idempotencyKey: modelCallIdempotencyKey(scope, 0, 1),
        type: "model.call.settled",
      },
    ]);
  });

  it("publishes usage once when the SDK repeats a model terminal callback", async () => {
    let inputTokens = 0;
    const completed = vi.fn((event: InstrumentationModelCallTerminalEvent) => {
      if (event.type === "model.call.settled" && event.outcome === "completed") {
        inputTokens += event.usage.inputTokens ?? 0;
      }
    });
    const bridge = createAiSdkHookBridge(
      scope,
      createInstrumentationHooks([{ events: { "model.call.settled": completed }, name: "usage" }]),
    );
    const execute = vi.fn(async () => "result");
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);
    await bridge.executeLanguageModelCall!({ callId: "call-1", execute });
    const terminal = {
      callId: "call-1",
      content: [],
      finishReason: "stop",
      performance: { responseTimeMs: 1 },
      responseId: "response-1",
      usage: { inputTokens: 10, outputTokens: 5 },
    };

    await Promise.all([
      Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [terminal]),
      Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [terminal]),
    ]);

    expect(execute).toHaveBeenCalledOnce();
    expect(completed).toHaveBeenCalledOnce();
    expect(inputTokens).toBe(10);
  });

  it("uses an eve-owned context runner while executing the model exactly once", async () => {
    const order: string[] = [];
    const hooks = createInstrumentationHooks([]);
    const bridge = createAiSdkHookBridge(scope, hooks, async (_operation, execute) => {
      order.push("enter");
      const result = await execute();
      order.push("exit");
      return result;
    });
    const execute = vi.fn(async () => "result");
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);

    const result = await bridge.executeLanguageModelCall!({
      callId: "call-1",
      execute,
    });

    expect(result).toBe("result");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["enter", "exit"]);
  });

  it("passes the identity captured at model-call start to the context runner", async () => {
    const ids: string[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: { "model.call.started": (event) => void ids.push(event.idempotencyKey) },
        name: "recorder",
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks, (operation, execute) => {
      ids.push(operation.idempotencyKey);
      return execute();
    });
    Reflect.apply(bridge.onStart!, bridge, [
      { callId: "call-1", modelId: "model", operationId: "ai.streamText", provider: "test" },
    ]);
    await Reflect.apply(bridge.onStepStart!, bridge, [{ callId: "call-1", stepNumber: 0 }]);
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);
    await Reflect.apply(bridge.onStepStart!, bridge, [{ callId: "call-1", stepNumber: 1 }]);

    await bridge.executeLanguageModelCall!({ callId: "call-1", execute: async () => "result" });

    const expected = modelCallIdempotencyKey(scope, 0, 0);
    expect(ids).toEqual([expected, expected]);
  });

  it("executes directly when no start identity exists", async () => {
    let adapterCalls = 0;
    const hooks = createInstrumentationHooks([]);
    const bridge = createAiSdkHookBridge(scope, hooks, (_operation, execute) => {
      adapterCalls += 1;
      return execute();
    });
    const execute = vi.fn(async () => "result");

    expect(await bridge.executeLanguageModelCall!({ callId: "missing", execute })).toBe("result");
    expect(execute).toHaveBeenCalledOnce();
    expect(adapterCalls).toBe(0);
  });

  it("derives replay-stable model identity without the AI SDK call ID", async () => {
    const keys: string[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: { "model.call.started": (event) => void keys.push(event.idempotencyKey) },
        name: "keys",
      },
    ]);

    for (const callId of ["sdk-random-1", "sdk-random-2"]) {
      const bridge = createAiSdkHookBridge(scope, hooks);
      await Reflect.apply(bridge.onStepStart!, bridge, [{ callId, stepNumber: 2 }]);
      await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
        { callId, messages: [], modelId: "model", provider: "test", tools: undefined },
      ]);
    }

    expect(keys).toEqual([
      modelCallIdempotencyKey(scope, 2, 0),
      modelCallIdempotencyKey(scope, 2, 0),
    ]);
  });

  it("attaches merged runtime context to step and model started events", async () => {
    const stepStarted: InstrumentationModelStartedEvent[] = [];
    const modelStarted: InstrumentationModelCallStartedEvent[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: {
          "model.call.started": (event) => void modelStarted.push(event),
          "model.started": (event) => void stepStarted.push(event),
        },
        name: "context",
      },
    ]);
    const runtimeContext = { "eve.session.id": "session-1", "posthog.distinct_id": "user-1" };
    const bridge = createAiSdkHookBridge(scope, hooks, undefined, runtimeContext);

    await Reflect.apply(bridge.onStart!, bridge, [
      { callId: "call-1", modelId: "model", operationId: "ai.streamText", provider: "test" },
    ]);
    await Reflect.apply(bridge.onStepStart!, bridge, [{ callId: "call-1", stepNumber: 0 }]);
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);

    expect(stepStarted).toHaveLength(1);
    expect(stepStarted[0]!.runtimeContext).toEqual(runtimeContext);
    expect(modelStarted).toHaveLength(1);
    expect(modelStarted[0]!.runtimeContext).toEqual(runtimeContext);
  });

  it("omits runtime context from started events when the merged record is empty", async () => {
    const modelStarted: InstrumentationModelCallStartedEvent[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: { "model.call.started": (event) => void modelStarted.push(event) },
        name: "context",
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks, undefined, {});

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);

    expect(modelStarted).toHaveLength(1);
    expect(modelStarted[0]!.runtimeContext).toBeUndefined();
  });

  it("carries per-call metadata and strips private provider fields when outputs are disabled", async () => {
    const events: InstrumentationModelCallTerminalEvent[] = [];
    const hooks = createInstrumentationHooks([
      {
        name: "metadata",
        events: {
          "model.call.settled": (event) => {
            events.push(event);
          },
        },
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);
    const metadata = {
      gateway: {
        cost: "0.000082",
        generationId: "generation-1",
        groundingSegments: ["private result"],
      },
      google: { searchQueries: ["private query"] },
    };
    for (const [index, providerMetadata] of [metadata, undefined].entries()) {
      const callId = `call-${index}`;
      await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
        { callId, messages: [], modelId: "model", provider: "test" },
      ]);
      await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
        {
          callId,
          providerMetadata,
          content: [],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]);
    }
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "model.call.settled",
      outcome: "completed",
      idempotencyKey: modelCallIdempotencyKey(scope, 0, 0),
      providerMetadata: { gateway: { cost: "0.000082", generationId: "generation-1" } },
    });
    expect((events[1] as InstrumentationModelCallCompletedEvent).providerMetadata).toBeUndefined();
  });

  it("isolates a failing provider from the remaining providers", async () => {
    const logs = captureLogRecords();
    const after = vi.fn();
    const hooks = createInstrumentationHooks([
      {
        events: {
          "model.call.started"() {
            throw new Error("provider failed");
          },
        },
        name: "thrower",
      },
      {
        events: {
          "model.call.settled": after,
        },
        name: "after",
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    expect(after).toHaveBeenCalledOnce();
    expect(logs.records).toContainEqual(
      expect.objectContaining({ level: "warn", message: "instrumentation provider failed" }),
    );
  });

  it("terminalizes started operations when the attempt errors", async () => {
    const after = vi.fn();
    const hooks = createInstrumentationHooks([
      {
        events: { "model.call.settled": after },
        name: "after",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);
    const error = new Error("model failed");
    await Reflect.apply(bridge.onError!, bridge, [{ callId: "call-1", error }]);

    expect(after).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed", error, type: "model.call.settled" }),
      expect.anything(),
    );
  });

  it("does not publish a second tool lifecycle on SDK abort", async () => {
    const after = vi.fn();
    const hooks = createInstrumentationHooks([
      {
        events: { "call.settled": after },
        name: "after",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);
    const toolCall = { input: {}, toolCallId: "tool-1", toolName: "search" };

    await Reflect.apply(bridge.onToolExecutionStart!, bridge, [{ callId: "call-1", toolCall }]);
    const reason = new Error("model aborted");
    await Reflect.apply(bridge.onAbort!, bridge, [{ callId: "call-1", reason, steps: [] }]);

    expect(after).not.toHaveBeenCalled();
  });

  it("publishes an immutable operation projection to every provider", async () => {
    const mutator = vi.fn((event: InstrumentationModelStartedEvent) => {
      expect(Object.isFrozen(event)).toBe(true);
      expect(Object.isFrozen(event.operation)).toBe(true);
      expect(Reflect.set(event.operation, "modelId", "corrupted-model")).toBe(false);
      expect(Reflect.set(event.operation, "operationId", "corrupted-operation")).toBe(false);
      expect(Reflect.set(event.operation, "provider", "corrupted-provider")).toBe(false);
    });
    const started = vi.fn();
    const hooks = createInstrumentationHooks([
      { events: { "model.started": mutator }, name: "mutator" },
      { events: { "model.started": started }, name: "started" },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    Reflect.apply(bridge.onStart!, bridge, [
      { callId: "call-1", modelId: "model", operationId: "ai.streamText", provider: "test" },
    ]);
    await Reflect.apply(bridge.onStepStart!, bridge, [{ callId: "call-1", stepNumber: 0 }]);

    const expected = {
      idempotencyKey: attemptIdempotencyKey(scope),
      operation: { modelId: "model", operationId: "ai.streamText", provider: "test" },
      scope,
      type: "model.started",
    };
    expect(mutator).toHaveBeenCalledExactlyOnceWith(expected, expect.anything());
    expect(started).toHaveBeenCalledExactlyOnceWith(expected, expect.anything());
  });

  it("projects the model call callbacks onto eve fields only", async () => {
    const before = vi.fn((event: InstrumentationModelCallStartedEvent) => {
      if (event.input === undefined) throw new Error("expected model input");
      expect(Object.isFrozen(event)).toBe(true);
      expect(Object.isFrozen(event.input)).toBe(true);
      expect(Object.isFrozen(event.input.messages)).toBe(true);
      expect(Object.isFrozen(event.model)).toBe(true);
    });
    const after = vi.fn((event: InstrumentationModelCallTerminalEvent) => {
      if (!(event.type === "model.call.settled" && event.outcome === "completed"))
        throw new Error("expected completed model call");
      if (event.content === undefined) throw new Error("expected model content");
      expect(Object.isFrozen(event)).toBe(true);
      expect(Object.isFrozen(event.content)).toBe(true);
      expect(event.content.every((part) => Object.isFrozen(part))).toBe(true);
      expect(Object.isFrozen(event.usage)).toBe(true);
      expect(Object.isFrozen(event.usage.inputTokenDetails)).toBe(true);
    });
    const hooks = createInstrumentationHooks([
      {
        events: { "model.call.settled": after, "model.call.started": before },
        name: "spy",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      {
        callId: "call-1",
        instructions: "be brief",
        messages: [{ content: "hi", role: "user" }],
        modelId: "model",
        provider: "test",
        tools: undefined,
      },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [
          { text: "thinking", type: "reasoning" },
          { text: "hello", type: "text" },
          { input: { a: 1 }, toolCallId: "tool-1", toolName: "search", type: "tool-call" },
          {
            input: { a: 1 },
            output: "ok",
            toolCallId: "tool-1",
            toolName: "search",
            type: "tool-result",
          },
          {
            error: "boom",
            input: { a: 2 },
            toolCallId: "tool-2",
            toolName: "search",
            type: "tool-error",
          },
          { type: "some-future-kind" },
        ],
        finishReason: "tool-calls",
        modelId: "response-model",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: {
          inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 4 },
          inputTokens: 1,
          outputTokens: 2,
        },
      },
    ]);

    expect(before).toHaveBeenCalledExactlyOnceWith(
      {
        idempotencyKey: modelCallIdempotencyKey(scope, 0, 0),
        input: { instructions: "be brief", messages: [{ content: "hi", role: "user" }] },
        model: { modelId: "model", provider: "test" },
        scope,
        type: "model.call.started",
      },
      expect.anything(),
    );
    expect(after).toHaveBeenCalledExactlyOnceWith(
      {
        outcome: "completed",
        content: [
          { text: "thinking", type: "reasoning" },
          { text: "hello", type: "text" },
          { callId: "tool-1", input: { a: 1 }, toolName: "search", type: "tool-call" },
          {
            callId: "tool-1",
            input: { a: 1 },
            output: "ok",
            toolName: "search",
            type: "tool-result",
          },
          {
            callId: "tool-2",
            error: "boom",
            input: { a: 2 },
            toolName: "search",
            type: "tool-error",
          },
        ],
        finishReason: "tool-calls",
        idempotencyKey: modelCallIdempotencyKey(scope, 0, 0),
        responseModelId: "response-model",
        responseId: "response-1",
        scope,
        type: "model.call.settled",
        usage: {
          inputTokenDetails: { cacheReadTokens: 3, cacheWriteTokens: 4 },
          inputTokens: 1,
          outputTokens: 2,
        },
      },
      expect.anything(),
    );
  });

  it.each([
    { output: "ok", type: "tool-result" },
    { error: "boom", type: "tool-error" },
  ])("does not publish a tool lifecycle for SDK $type callbacks", async (toolOutput) => {
    const before = vi.fn();
    const after = vi.fn();
    const hooks = createInstrumentationHooks([
      {
        events: {
          "call.settled": after,
          "call.requested": before,
        },
        name: "spy",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);
    const toolCall = { input: { q: "eve" }, toolCallId: "tool-1", toolName: "search" };

    await Reflect.apply(bridge.onToolExecutionStart!, bridge, [{ callId: "call-1", toolCall }]);
    await Reflect.apply(bridge.onToolExecutionEnd!, bridge, [
      { callId: "call-1", toolCall, toolExecutionMs: 1, toolOutput },
    ]);

    expect(before).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it("omits content from the projection when no provider asked for it", async () => {
    const modelStarted = vi.fn();
    const modelCompleted = vi.fn();
    const hooks = createInstrumentationHooks([
      {
        events: {
          "model.call.settled": modelCompleted,
          "model.call.started": modelStarted,
        },
        name: "metadata-only",
      },
    ]);
    const run = vi.fn(async (_operation, execute) => execute());
    const bridge = createAiSdkHookBridge(scope, hooks, run, undefined, () => true);
    const toolCall = { input: { q: "eve" }, toolCallId: "tool-1", toolName: "search" };

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      {
        callId: "call-1",
        instructions: "be brief",
        messages: [{ content: "hi", role: "user" }],
        modelId: "model",
        provider: "test",
        tools: undefined,
      },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [{ text: "hello", type: "text" }],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    ]);
    await Reflect.apply(bridge.onToolExecutionStart!, bridge, [{ callId: "call-1", toolCall }]);
    await Reflect.apply(bridge.executeTool!, bridge, [
      { toolCallId: "tool-1", execute: () => Promise.resolve("ok") },
    ]);
    await Reflect.apply(bridge.onToolExecutionEnd!, bridge, [
      {
        callId: "call-1",
        toolCall,
        toolExecutionMs: 1,
        toolOutput: { output: "ok", type: "tool-result" },
      },
    ]);

    expect(modelStarted.mock.calls[0]?.[0].input).toBeUndefined();
    expect(modelCompleted.mock.calls[0]?.[0].content).toBeUndefined();
    expect(modelCompleted.mock.calls[0]?.[0].finishReason).toBe("stop");
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      type: "tool.call",
      toolName: "search",
      frameworkTool: true,
      input: undefined,
    });
  });

  it("does not publish an extra tool start from the SDK callback", async () => {
    const metadataOnly = vi.fn();
    const wantsContent = vi.fn();
    const hooks = createInstrumentationHooks([
      { events: { "call.requested": metadataOnly }, name: "metadata-only" },
      {
        events: { "call.requested": wantsContent },
        name: "wants-content",
        tracePolicy: contentTracePolicy,
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onToolExecutionStart!, bridge, [
      { callId: "call-1", toolCall: { input: { q: "eve" }, toolCallId: "t", toolName: "search" } },
    ]);

    expect(wantsContent).not.toHaveBeenCalled();
    expect(metadataOnly).not.toHaveBeenCalled();
  });
  it("keeps each provider's state to itself", async () => {
    const observed = new Map<string, unknown>();
    const provider = (name: string): InstrumentationProviderDefinition => {
      const own = new Map<string, string>();
      return {
        events: {
          "model.call.settled": (event) => {
            observed.set(name, own.get(event.idempotencyKey));
          },
          "model.call.started": (event) => void own.set(event.idempotencyKey, `${name}-state`),
        },
        name,
      };
    };
    const hooks = createInstrumentationHooks([provider("a"), provider("b")]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "call-1", messages: [], modelId: "model", provider: "test", tools: undefined },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    expect(observed).toEqual(
      new Map([
        ["a", "a-state"],
        ["b", "b-state"],
      ]),
    );
  });

  it("skips a terminal handler when the operation never started", async () => {
    const completed = vi.fn();
    const hooks = createInstrumentationHooks([
      { events: { "model.call.settled": completed }, name: "completed" },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "call-1",
        content: [],
        finishReason: "stop",
        performance: { responseTimeMs: 1 },
        responseId: "response-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);

    expect(completed).not.toHaveBeenCalled();
  });

  it("retains state for parallel tool starts", async () => {
    const resolvers = new Map<string, () => void>();
    const started = new Map<string, string>();
    const terminalStates = new Map<string, unknown>();
    const hooks = createInstrumentationHooks([]);
    const run: InstrumentationContextRunner = async (operation, execute) => {
      started.set(
        operation.idempotencyKey,
        await new Promise<string>((resolve) => {
          resolvers.set(operation.idempotencyKey, () =>
            resolve(`state:${operation.idempotencyKey}`),
          );
        }),
      );
      const result = await execute();
      terminalStates.set(operation.idempotencyKey, started.get(operation.idempotencyKey));
      return result;
    };
    const bridge = createAiSdkHookBridge(scope, hooks, run);
    const start = (toolCallId: string) =>
      Reflect.apply(bridge.onToolExecutionStart!, bridge, [
        {
          callId: "call-1",
          toolCall: { input: {}, toolCallId, toolName: "search" },
        },
      ]);
    await Promise.all([start("tool-1"), start("tool-2")]);
    const first = Reflect.apply(bridge.executeTool!, bridge, [
      { toolCallId: "tool-1", execute: () => Promise.resolve() },
    ]);
    const second = Reflect.apply(bridge.executeTool!, bridge, [
      { toolCallId: "tool-2", execute: () => Promise.resolve() },
    ]);
    await vi.waitFor(() => expect(resolvers.size).toBe(2));

    const firstId = toolCallIdempotencyKey(scope, "tool-1", 0);
    const secondId = toolCallIdempotencyKey(scope, "tool-2", 0);
    resolvers.get(secondId)!();
    resolvers.get(firstId)!();
    await Promise.all([first, second]);

    const end = (toolCallId: string) =>
      Reflect.apply(bridge.onToolExecutionEnd!, bridge, [
        {
          callId: "call-1",
          messages: [],
          toolCall: { input: {}, toolCallId, toolName: "search" },
          toolExecutionMs: 1,
          toolOutput: { output: {}, type: "tool-result" },
        },
      ]);
    await Promise.all([end("tool-1"), end("tool-2")]);

    expect(terminalStates).toEqual(
      new Map([
        [firstId, `state:${firstId}`],
        [secondId, `state:${secondId}`],
      ]),
    );
  });

  it("projects timeToFirstResponseMs and content-free providerToolCalls even when output capture is disabled", async () => {
    const settled: InstrumentationModelCallCompletedEvent[] = [];
    const hooks = createInstrumentationHooks([
      {
        events: {
          "model.call.settled": (event) => {
            if (event.outcome === "completed") settled.push(event);
          },
        },
        name: "metadata-only",
        tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
      },
    ]);
    const bridge = createAiSdkHookBridge(scope, hooks);

    bridge.onStart?.({
      modelId: "gpt-5",
      operationId: "ai.streamText",
      provider: "openai",
    } as never);
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "c-stream", messages: [], modelId: "gpt-5", provider: "openai" },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "c-stream",
        content: [
          {
            input: { query: "sensitive query" },
            providerExecuted: true,
            toolCallId: "ws-1",
            toolName: "web_search",
            type: "tool-call",
          },
          {
            output: { results: ["secret"] },
            providerExecuted: true,
            toolCallId: "ws-1",
            toolName: "web_search",
            type: "tool-result",
          },
        ],
        finishReason: "stop",
        modelId: "gpt-5",
        performance: { responseTimeMs: 900, timeToFirstOutputMs: 123 },
        usage: { inputTokens: 10, outputTokens: 20 },
      },
    ]);

    expect(settled).toHaveLength(1);
    expect(settled[0]?.content).toBeUndefined();
    expect(settled[0]?.timeToFirstResponseMs).toBe(123);
    expect(settled[0]?.providerToolCalls).toEqual([{ callId: "ws-1", toolName: "web_search" }]);

    bridge.onStart?.({
      modelId: "gpt-5",
      operationId: "ai.generateText",
      provider: "openai",
    } as never);
    await Reflect.apply(bridge.onLanguageModelCallStart!, bridge, [
      { callId: "c-gen", messages: [], modelId: "gpt-5", provider: "openai" },
    ]);
    await Reflect.apply(bridge.onLanguageModelCallEnd!, bridge, [
      {
        callId: "c-gen",
        content: [],
        finishReason: "stop",
        modelId: "gpt-5",
        performance: { responseTimeMs: 456, timeToFirstOutputMs: 99 },
        usage: { inputTokens: 10, outputTokens: 20 },
      },
    ]);
    expect(settled[1]?.timeToFirstResponseMs).toBe(456);
    expect(settled[1]?.providerToolCalls).toBeUndefined();
  });
});
