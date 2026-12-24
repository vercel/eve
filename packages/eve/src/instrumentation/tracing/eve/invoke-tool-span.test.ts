import { context as apiContext, trace as apiTrace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ParentTraceContextKey, SessionTraceSeedKey } from "#context/keys.js";
import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import { registerInstrumentationRuntime } from "#instrumentation/runtime.js";
import { ContextAgentTraceStateStore } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { withInvokeToolSpan } from "#instrumentation/tracing/eve/invoke-tool-span.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

describe("withInvokeToolSpan", () => {
  let exporter: InMemorySpanExporter;
  let manager: AsyncLocalStorageContextManager;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    manager = new AsyncLocalStorageContextManager().enable();
    apiContext.setGlobalContextManager(manager);
    apiTrace.setGlobalTracerProvider(provider);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    apiTrace.disable();
    apiContext.disable();
    manager.disable();
    await provider.shutdown();
  });

  it("delegates vercel.session_id to eveOutputMapping instead of hand-writing input.sessionId", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: createInstrumentationHooks([]),
      otelSettings: {
        functionId: undefined,
        traceChannelRequests: false,
        tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
      },
      runInContext: (_operation, execute) => execute(),
      shutdown: async () => undefined,
    });

    const ctx = new ContextContainer();
    const store = new ContextAgentTraceStateStore(ctx);

    const result = await contextStorage.run(ctx, () => {
      store.set("session", "child-session", {
        context: { spanId: "b".repeat(16), traceFlags: 1, traceId: "a".repeat(32) },
        rootSessionId: "root-session",
        traceSessionId: "trace-root-session",
      });
      return withInvokeToolSpan(
        {
          agentName: "test-agent",
          auth: alice,
          callId: "call-1",
          input: {},
          origin: undefined,
          sessionId: "child-session",
          toolName: "lookup",
        },
        async () => ({
          modelOutput: { type: "json", value: { ok: true } },
          outcome: "completed",
          output: { ok: true },
        }),
      );
    });

    expect(result).toEqual({
      modelOutput: { type: "json", value: { ok: true } },
      outcome: "completed",
      output: { ok: true },
    });
    const [span] = exporter.getFinishedSpans();
    expect(span?.attributes["agent.run.id"]).toBe("child-session");
    expect(span?.attributes["vercel.session_id"]).toBe("trace-root-session");
  });

  it("executes without emitting a span when tracePolicy drops the tool call", async () => {
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: createInstrumentationHooks([]),
      otelSettings: {
        functionId: undefined,
        traceChannelRequests: false,
        tracePolicy: () => ({ emit: false }),
      },
      runInContext: (_operation, execute) => execute(),
      shutdown: async () => undefined,
    });

    const result = await withInvokeToolSpan(
      {
        agentName: "test-agent",
        auth: alice,
        callId: "call-drop",
        input: {},
        origin: undefined,
        sessionId: "session-drop",
        toolName: "lookup",
      },
      async () => ({
        modelOutput: { type: "json", value: { dropped: true } },
        outcome: "completed",
        output: { dropped: true },
      }),
    );

    expect(result).toEqual({
      modelOutput: { type: "json", value: { dropped: true } },
      outcome: "completed",
      output: { dropped: true },
    });
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it("enforces forwarded trace policy ceiling from active context even when settings.tracePolicy allows content", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: createInstrumentationHooks([]),
      otelSettings: {
        functionId: undefined,
        traceChannelRequests: false,
        tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
      },
      runInContext: (_operation, execute) => execute(),
      shutdown: async () => undefined,
    });

    const ctx = new ContextContainer();
    ctx.set(ParentTraceContextKey, {
      forwardedTracePolicy: {
        ceiling: { recordInputs: false, recordOutputs: false },
        originAudience: "private",
      },
      spanId: "b".repeat(16),
      traceFlags: 1,
      traceId: "a".repeat(32),
    });

    await contextStorage.run(ctx, () =>
      withInvokeToolSpan(
        {
          agentName: "test-agent",
          auth: alice,
          callId: "call-ceiling",
          input: { secret: "top-secret-arg" },
          origin: undefined,
          sessionId: "session-ceiling",
          toolName: "lookup",
        },
        async (observer) => {
          await observer.executing({ secret: "top-secret-arg" });
          return {
            modelOutput: { type: "json", value: { secret: "top-secret-result" } },
            outcome: "completed",
            output: { secret: "top-secret-result" },
          };
        },
      ),
    );

    const [span] = exporter.getFinishedSpans();
    expect(span).toBeDefined();
    expect(span?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(span?.attributes["gen_ai.tool.call.result"]).toBeUndefined();
  });

  it("respects persisted session trace decision and SessionTraceSeedKey drop decision", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    registerInstrumentationRuntime({
      forceFlush: async () => undefined,
      hooks: createInstrumentationHooks([]),
      otelSettings: {
        functionId: undefined,
        traceChannelRequests: false,
        tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
      },
      runInContext: (_operation, execute) => execute(),
      shutdown: async () => undefined,
    });

    const persistedCtx = new ContextContainer();
    const store = new ContextAgentTraceStateStore(persistedCtx);
    await contextStorage.run(persistedCtx, () => {
      store.set("session", "session-persisted", {
        context: { spanId: "b".repeat(16), traceFlags: 1, traceId: "a".repeat(32) },
        decision: { action: "record", recordInputs: false, recordOutputs: false },
        rootSessionId: "session-persisted",
        traceSessionId: "session-persisted",
      });
      return withInvokeToolSpan(
        {
          agentName: "test-agent",
          auth: alice,
          callId: "call-persisted",
          input: { secret: "persisted-secret-arg" },
          origin: undefined,
          sessionId: "session-persisted",
          toolName: "lookup",
        },
        async (observer) => {
          await observer.executing({ secret: "persisted-secret-arg" });
          return {
            modelOutput: { type: "json", value: { secret: "persisted-secret-result" } },
            outcome: "completed",
            output: { secret: "persisted-secret-result" },
          };
        },
      );
    });

    const [persistedSpan] = exporter.getFinishedSpans();
    expect(persistedSpan).toBeDefined();
    expect(persistedSpan?.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(persistedSpan?.attributes["gen_ai.tool.call.result"]).toBeUndefined();

    exporter.reset();
    const droppedCtx = new ContextContainer();
    droppedCtx.set(SessionTraceSeedKey, {
      decision: { action: "drop" },
      spanId: "d".repeat(16),
      traceFlags: 0,
      traceId: "c".repeat(32),
    });

    await contextStorage.run(droppedCtx, () =>
      withInvokeToolSpan(
        {
          agentName: "test-agent",
          auth: alice,
          callId: "call-seed-drop",
          input: { secret: "dropped" },
          origin: undefined,
          sessionId: "session-seed-drop",
          toolName: "lookup",
        },
        async () => ({
          modelOutput: { type: "json", value: { ok: true } },
          outcome: "completed",
          output: { ok: true },
        }),
      ),
    );

    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });
});
