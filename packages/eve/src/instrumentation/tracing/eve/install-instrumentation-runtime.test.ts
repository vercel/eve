import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ConversationIdKey } from "#context/keys.js";
import { sessionIdempotencyKey, turnIdempotencyKey } from "#instrumentation/lifecycle.js";
import { createInstrumentationScopeSnapshotSync } from "#instrumentation/scope-snapshot.js";
import { installInstrumentationRuntime } from "#instrumentation/tracing/eve/install-instrumentation-runtime.js";
import {
  otelIntegration,
  collectOtelPipeline,
} from "#instrumentation/tracing/eve/otel-declaration.js";

const { forceFlush, internalTerminalState, shutdown } = vi.hoisted(() => ({
  forceFlush: vi.fn(async () => undefined),
  internalTerminalState: vi.fn(),
  shutdown: vi.fn(async () => undefined),
}));

vi.mock("#instrumentation/tracing/eve/otel-registration.js", () => ({
  registerOtel: () => ({
    forceFlush,
    shutdown,
    provider: { getTracer: () => ({}) },
    idGenerator: {
      allocateSpanId: () => "1".repeat(16),
      withSpanId: (_spanId: string, run: () => unknown) => run(),
    },
    samplesTrace: () => true,
  }),
}));

vi.mock("#instrumentation/tracing/eve/agent-otel-provider.js", () => ({
  createAgentOtelInstrumentation: () => ({
    hook: {
      events: {
        "turn.settled": (_event: unknown, ctx: { state: { get(): unknown } }) => {
          internalTerminalState(ctx.state.get());
        },
        "turn.started": (_event: unknown, ctx: { state: { set(value: string): void } }) => {
          ctx.state.set("framework");
        },
      },
      name: "eve.otel",
    },
    runInContext: (_operation: unknown, execute: () => PromiseLike<unknown>) => execute(),
  }),
}));

const RUNTIME_GLOBAL_KEY = Symbol.for("eve.instrumentation-runtime");

describe("installInstrumentationRuntime", () => {
  beforeEach(() => {
    forceFlush.mockClear();
    internalTerminalState.mockClear();
    shutdown.mockClear();
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
  });

  it("flushes and shuts down the registered tracer provider", async () => {
    const providerFlush = vi.fn();
    const providerShutdown = vi.fn();
    const runtime = installInstrumentationRuntime({
      collected: collectOtelPipeline([otelIntegration()]),
      frameworkVersion: "test",
      providers: [{ flush: providerFlush, name: "test", shutdown: providerShutdown }],
      serviceName: "weather",
    });

    await runtime.forceFlush();
    await runtime.shutdown();
    await runtime.shutdown();

    expect(forceFlush).toHaveBeenCalledOnce();
    expect(providerFlush).toHaveBeenCalledOnce();
    expect(runtime.memoryOperations).toBe(true);
    expect(runtime.ownsAgentSpans).toBe(true);
    expect(runtime.otelSettings).toEqual({
      functionId: undefined,
      traceChannelRequests: false,
    });
    expect(shutdown).toHaveBeenCalledOnce();
    expect(providerShutdown).toHaveBeenCalledOnce();
  });

  it("flushes providers and OTel concurrently and shuts down providers before OTel", async () => {
    const providerFlushGate = Promise.withResolvers<void>();
    const otelFlushGate = Promise.withResolvers<undefined>();
    const providerShutdownGate = Promise.withResolvers<void>();
    const otelShutdownGate = Promise.withResolvers<undefined>();
    const providerFlush = vi.fn(() => providerFlushGate.promise);
    const providerShutdown = vi.fn(() => providerShutdownGate.promise);
    forceFlush.mockImplementationOnce(() => otelFlushGate.promise);
    shutdown.mockImplementationOnce(() => otelShutdownGate.promise);

    const runtime = installInstrumentationRuntime({
      collected: collectOtelPipeline([otelIntegration()]),
      frameworkVersion: "test",
      providers: [{ flush: providerFlush, name: "test", shutdown: providerShutdown }],
      serviceName: "weather",
    });

    let flushSettled = false;
    const flushPromise = runtime.forceFlush().then(() => {
      flushSettled = true;
    });
    expect(providerFlush).toHaveBeenCalledOnce();
    expect(forceFlush).toHaveBeenCalledOnce();
    providerFlushGate.resolve();
    await Promise.resolve();
    expect(flushSettled).toBe(false);
    otelFlushGate.resolve(undefined);
    await flushPromise;
    expect(flushSettled).toBe(true);

    let shutdownSettled = false;
    const shutdownPromise = runtime.shutdown().then(() => {
      shutdownSettled = true;
    });
    expect(providerShutdown).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
    providerShutdownGate.resolve();
    await vi.waitFor(() => {
      expect(shutdown).toHaveBeenCalledOnce();
    });
    expect(shutdownSettled).toBe(false);
    otelShutdownGate.resolve(undefined);
    await shutdownPromise;
    expect(shutdownSettled).toBe(true);
  });

  it("enables memory operations only for OTel or a provider that handles them", () => {
    const withoutMemory = installInstrumentationRuntime({
      collected: collectOtelPipeline([]),
      frameworkVersion: "test",
      providers: [{ events: { "turn.started": vi.fn() }, name: "turns" }],
      serviceName: "weather",
    });
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
    const withMemory = installInstrumentationRuntime({
      collected: collectOtelPipeline([]),
      frameworkVersion: "test",
      providers: [{ events: { "memory.operation.started": vi.fn() }, name: "memory" }],
      serviceName: "weather",
    });

    expect(withoutMemory.memoryOperations).toBe(false);
    expect(withMemory.memoryOperations).toBe(true);
  });

  it.each([
    ["completed", "conversation-1", true],
    ["failed", "conversation-1", true],
    ["completed", "child-1", false],
    ["failed", "child-1", false],
  ] as const)(
    "releases conversation traces after a %s session.ended for %s",
    async (outcome, sessionId, expectedRelease) => {
      const releaseConversation = vi.fn(async () => true);
      const processor = {
        forceFlush: vi.fn(async () => undefined),
        onEnd: vi.fn(),
        onStart: vi.fn(),
        releaseConversation,
        shutdown: vi.fn(async () => undefined),
      };
      const runtime = installInstrumentationRuntime({
        collected: collectOtelPipeline([otelIntegration({ spanProcessors: [processor] })]),
        frameworkVersion: "test",
        providers: [],
        serviceName: "weather",
      });
      const context = new ContextContainer();
      context.set(ConversationIdKey, "conversation-1");
      const trace = traceContext("unknown");
      const hooks = runtime.hooks.forTrace!(trace, {
        snapshot: createInstrumentationScopeSnapshotSync({
          agentName: trace.agentName,
          context,
          conversation: trace,
        }),
      });
      const event = {
        idempotencyKey: sessionIdempotencyKey(sessionId),
        outcome,
        sessionId,
        type: "session.ended" as const,
        ...(outcome === "failed" ? { error: new Error("failed") } : undefined),
      };

      await hooks.publish(event);

      expect(releaseConversation.mock.calls).toEqual(expectedRelease ? [["conversation-1"]] : []);
    },
  );

  it("isolates authored state from an internal provider with the same name", async () => {
    const authoredTerminalState = vi.fn();
    const runtime = installInstrumentationRuntime({
      collected: collectOtelPipeline([otelIntegration()]),
      frameworkVersion: "test",
      providers: [
        {
          events: {
            "turn.settled": (_event, ctx) => authoredTerminalState(ctx.state.get()),
            "turn.started": (_event, ctx) => ctx.state.set("authored"),
          },
          name: "eve.otel",
          stateNamespace: "authored:eve.otel",
        },
      ],
      serviceName: "weather",
    });
    const idempotencyKey = turnIdempotencyKey("session-1", "turn-1");
    const trace = traceContext("unknown");
    const context = new ContextContainer();
    const hooks = runtime.hooks.forTrace!(trace, {
      snapshot: createInstrumentationScopeSnapshotSync({
        agentName: trace.agentName,
        context,
        conversation: trace,
      }),
    });

    await hooks.publish({
      idempotencyKey,
      rootSessionId: "session-1",
      sequence: 0,
      sessionId: "session-1",
      turnId: "turn-1",
      type: "turn.started",
    });
    await hooks.publish({
      idempotencyKey,
      sessionId: "session-1",
      turnId: "turn-1",
      outcome: "completed",
      type: "turn.settled",
    });

    expect(internalTerminalState).toHaveBeenCalledExactlyOnceWith("framework");
    expect(authoredTerminalState).toHaveBeenCalledExactlyOnceWith("authored");
  });
});

const traceContext = (audience: "public" | "private" | "unknown") => ({
  agentName: "weather",
  audience,
  channel: { kind: "http" as const },
  environment: "production" as const,
  principalType: "anonymous",
});
