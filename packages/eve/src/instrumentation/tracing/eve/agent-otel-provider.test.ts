import { context as apiContext } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentSpanIdGenerator, otelTelemetry } from "@vercel/agent-runs";
import { ContextContainer } from "#context/container.js";
import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import { actionIdempotencyKey } from "#instrumentation/idempotency.js";
import { instrumentationScope } from "#instrumentation/scope.js";
import { createAgentOtelInstrumentation } from "#instrumentation/tracing/eve/agent-otel-provider.js";
import { traceSessionIdFromContext } from "#instrumentation/tracing/eve/conversation-context.js";
import { eveOutputMapping } from "#instrumentation/tracing/eve/profile.js";
import { InMemoryAgentTraceStateStore } from "#testing/in-memory-agent-trace-state-store.js";

describe("createAgentOtelInstrumentation bounded step and model span tracking", () => {
  let exporter: InMemorySpanExporter;
  let idGenerator: AgentSpanIdGenerator;
  let manager: AsyncLocalStorageContextManager;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    idGenerator = new AgentSpanIdGenerator();
    provider = new BasicTracerProvider({
      idGenerator,
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    manager = new AsyncLocalStorageContextManager().enable();
    apiContext.setGlobalContextManager(manager);
  });

  afterEach(async () => {
    apiContext.disable();
    manager.disable();
    await provider.shutdown();
  });

  function createHooks() {
    const otel = createAgentOtelInstrumentation({
      frameworkVersion: "test",
      idGenerator,
      stateStore: new InMemoryAgentTraceStateStore(),
      telemetry: otelTelemetry({
        idGenerator,
        mapping: eveOutputMapping(),
        provider,
        samplesTrace: () => true,
        tracerName: "eve.agent",
      }),
    });
    return createInstrumentationHooks([otel.hook]).forTrace!({
      agentName: "test-agent",
      audience: "public",
      channel: { kind: "http" },
      environment: "development",
      principalType: "anonymous",
    });
  }

  it("sweeps orphaned step and model spans when a session ends without step terminal events", async () => {
    const hooks = createHooks();
    const sessionId = "session-orphan-sweep";
    const turnId = "turn_0";
    const scope = instrumentationScope(
      {
        attempt: 0,
        functionId: "test-agent",
        rootSessionId: sessionId,
        runId: "run_0",
        sessionId,
        traceSessionId: sessionId,
        turnId,
      },
      0,
    );

    await hooks.publish({
      agentName: "test-agent",
      idempotencyKey: `session:${sessionId}`,
      rootSessionId: sessionId,
      sessionId,
      traceSessionId: sessionId,
      type: "session.started",
    });
    await hooks.publish({
      agentName: "test-agent",
      idempotencyKey: `turn:${sessionId}:${turnId}`,
      rootSessionId: sessionId,
      sequence: 0,
      sessionId,
      traceSessionId: sessionId,
      turnId,
      type: "turn.started",
    });
    await hooks.publish({
      idempotencyKey: `model-run:${sessionId}:run_0:0`,
      operation: { modelId: "test-model", operationId: "op_0", provider: "test-provider" },
      scope,
      type: "model.started",
    });
    await hooks.publish({
      idempotencyKey: `model-call:${sessionId}:run_0:0:0`,
      model: { modelId: "test-model", provider: "test-provider" },
      scope,
      type: "model.call.started",
    });

    expect(exporter.getFinishedSpans()).toHaveLength(0);

    await hooks.publish({
      idempotencyKey: `session-end:${sessionId}`,
      outcome: "completed",
      sessionId,
      type: "session.ended",
    });

    const finished = exporter.getFinishedSpans();
    expect(finished.some((span) => span.name.includes("test-model"))).toBe(true);
    expect(
      finished.some(
        (span) =>
          span.attributes["agent.step.index"] === 0 &&
          span.attributes["gen_ai.operation.name"] === "workflow",
      ),
    ).toBe(true);
  });

  it("sweeps orphaned step and model spans when a turn settles", async () => {
    const hooks = createHooks();
    const sessionId = "session-turn-sweep";
    const turnId = "turn_0";
    const scope = instrumentationScope(
      {
        attempt: 0,
        functionId: "test-agent",
        rootSessionId: sessionId,
        runId: "run_0",
        sessionId,
        traceSessionId: sessionId,
        turnId,
      },
      0,
    );

    await hooks.publish({
      agentName: "test-agent",
      idempotencyKey: `session:${sessionId}`,
      rootSessionId: sessionId,
      sessionId,
      traceSessionId: sessionId,
      type: "session.started",
    });
    await hooks.publish({
      agentName: "test-agent",
      idempotencyKey: `turn:${sessionId}:${turnId}`,
      rootSessionId: sessionId,
      sequence: 0,
      sessionId,
      traceSessionId: sessionId,
      turnId,
      type: "turn.started",
    });
    await hooks.publish({
      idempotencyKey: `model-run:${sessionId}:run_0:0`,
      operation: { modelId: "turn-model", operationId: "op_0", provider: "test-provider" },
      scope,
      type: "model.started",
    });
    await hooks.publish({
      idempotencyKey: `model-call:${sessionId}:run_0:0:0`,
      model: { modelId: "turn-model", provider: "test-provider" },
      scope,
      type: "model.call.started",
    });

    await hooks.publish({
      idempotencyKey: `turn-settled:${sessionId}:${turnId}`,
      outcome: "completed",
      sessionId,
      turnId,
      type: "turn.settled",
    });

    const finished = exporter.getFinishedSpans();
    expect(finished.some((span) => span.name.includes("turn-model"))).toBe(true);
    expect(
      finished.some(
        (span) =>
          span.attributes["agent.step.index"] === 0 &&
          span.attributes["gen_ai.operation.name"] === "workflow",
      ),
    ).toBe(true);
  });

  it("evicts and completes oldest orphaned step spans once tracked steps reach the cap", async () => {
    const hooks = createHooks();
    const turnId = "turn_0";

    for (let i = 0; i < 1025; i += 1) {
      const sessionId = `session-cap-${i}`;
      await hooks.publish({
        agentName: "test-agent",
        idempotencyKey: `session:${sessionId}`,
        rootSessionId: sessionId,
        sessionId,
        traceSessionId: sessionId,
        type: "session.started",
      });
      await hooks.publish({
        agentName: "test-agent",
        idempotencyKey: `turn:${sessionId}:${turnId}`,
        rootSessionId: sessionId,
        sequence: 0,
        sessionId,
        traceSessionId: sessionId,
        turnId,
        type: "turn.started",
      });
      const scope = instrumentationScope(
        {
          attempt: 0,
          functionId: "test-agent",
          rootSessionId: sessionId,
          runId: `run_${i}`,
          sessionId,
          traceSessionId: sessionId,
          turnId,
        },
        0,
      );
      await hooks.publish({
        idempotencyKey: `model-run:${sessionId}:run_${i}:0`,
        operation: { modelId: "cap-model", operationId: `op_${i}`, provider: "test-provider" },
        scope,
        type: "model.started",
      });
    }

    const evicted = exporter.getFinishedSpans();
    expect(evicted).toHaveLength(1);
    expect(evicted[0]?.attributes["agent.run.id"]).toBe("session-cap-0");
  });

  it("preserves vercel.session_id across deferred/resumed tool spans, tool-owned approval spans, and child spans inside tool.run", async () => {
    const previousVercelEnv = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = "production";
    try {
      const ctx = new ContextContainer();
      const stateStore = new InMemoryAgentTraceStateStore();
      const telemetry = otelTelemetry({
        idGenerator,
        mapping: eveOutputMapping(),
        provider,
        samplesTrace: () => true,
        tracerName: "eve.agent",
      });
      const otel = createAgentOtelInstrumentation({
        frameworkVersion: "test",
        idGenerator,
        stateStore,
        telemetry,
      });
      const hooks = createInstrumentationHooks([otel.hook]).forTrace!(
        {
          agentName: "test-agent",
          audience: "public",
          channel: { kind: "http" },
          environment: "development",
          principalType: "anonymous",
        },
        { ctx },
      );

      const sessionId = "child-session-1";
      const rootSessionId = "root-session-1";
      const traceSessionId = "trace-root-session-99";
      const turnId = "turn_0";
      const callId = "call_1";
      const interactionId = "approval_1";
      const scope = instrumentationScope(
        {
          attempt: 0,
          channelAudience: "public",
          functionId: "test-agent",
          rootSessionId,
          runId: "run_0",
          sessionId,
          traceSessionId,
          turnId,
        },
        0,
      );

      await hooks.publish({
        agentName: "test-agent",
        channelAudience: "public",
        idempotencyKey: `session:${sessionId}`,
        rootSessionId,
        sessionId,
        traceSessionId,
        type: "session.started",
      });
      await hooks.publish({
        agentName: "test-agent",
        idempotencyKey: `turn:${sessionId}:${turnId}`,
        rootSessionId,
        sequence: 0,
        sessionId,
        traceSessionId,
        turnId,
        type: "turn.started",
      });
      await hooks.publish({
        idempotencyKey: `model-run:${sessionId}:run_0:0`,
        operation: { modelId: "test-model", operationId: "op_0", provider: "test-provider" },
        scope,
        type: "model.started",
      });
      const callKey = actionIdempotencyKey(sessionId, turnId, callId);
      await hooks.publish({
        callId,
        capability: { kind: "tool", name: "lookup" },
        frameworkTool: false,
        idempotencyKey: callKey,
        input: { query: "oslo" },
        scope,
        toolName: "lookup",
        type: "call.requested",
      });
      await hooks.publish({
        call: { callId, name: "lookup" },
        idempotencyKey: `interaction-open:${interactionId}`,
        interactionId,
        kind: "approval",
        request: { prompt: "Approve lookup" },
        scope,
        type: "interaction.opened",
      });
      await hooks.publish({
        idempotencyKey: `interaction-settled:${interactionId}`,
        interactionId,
        kind: "approval",
        outcome: "accepted",
        responder: { id: "alice", type: "user" },
        scope,
        type: "interaction.settled",
      });

      let activeToolTraceSessionId: string | undefined;
      await otel.runInContext(
        {
          callId,
          frameworkTool: false,
          idempotencyKey: callKey,
          input: { query: "oslo" },
          scope,
          toolName: "lookup",
          type: "tool.call",
        },
        async () => {
          activeToolTraceSessionId = traceSessionIdFromContext(apiContext.active());
          const child = otelTelemetry({
            mapping: eveOutputMapping(),
            provider,
            tracerName: "eve.child",
          }).startSpan({
            attributes: { "agent.run.id": sessionId },
            name: "child.tool.work",
            operationId: "child-work",
            type: "step",
          });
          child.end();
          return { ok: true };
        },
        ctx,
      );

      await hooks.publish({
        idempotencyKey: callKey,
        outcome: "completed",
        output: { ok: true },
        scope,
        type: "call.settled",
      });
      await hooks.publish({
        idempotencyKey: `model-run:${sessionId}:run_0:0`,
        outcome: "completed",
        scope,
        type: "model.settled",
      });
      await hooks.publish({
        idempotencyKey: `turn-settled:${sessionId}:${turnId}`,
        outcome: "completed",
        sessionId,
        turnId,
        type: "turn.settled",
      });

      expect(activeToolTraceSessionId).toBe(traceSessionId);
      const finished = exporter.getFinishedSpans();
      const toolSpan = finished.find((span) => span.name === "execute_tool lookup");
      const approvalSpan = finished.find((span) => span.name.includes("approval"));
      const childSpan = finished.find((span) => span.name === "child.tool.work");
      const turnSpan = finished.find((span) => span.name === "invoke_agent test-agent");

      expect(toolSpan?.attributes["vercel.session_id"]).toBe(traceSessionId);
      expect(approvalSpan?.attributes["vercel.session_id"]).toBe(traceSessionId);
      expect(childSpan?.attributes["vercel.session_id"]).toBe(traceSessionId);
      expect(turnSpan?.attributes["vercel.session_id"]).toBe(traceSessionId);
    } finally {
      if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previousVercelEnv;
    }
  });
});
