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
import { createInstrumentationHooks } from "#instrumentation/lifecycle.js";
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
    const store = new ContextAgentTraceStateStore();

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
});
