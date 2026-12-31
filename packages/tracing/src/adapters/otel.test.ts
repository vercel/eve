import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { context, createContextKey, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { otelTelemetry } from "./otel.js";

describe("otelTelemetry mapping context", () => {
  let exporter: InMemorySpanExporter;
  let manager: AsyncLocalStorageContextManager;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
  });

  afterEach(async () => {
    context.disable();
    manager.disable();
    await provider.shutdown();
  });

  it("activates the span parent context around output mapping even when active context is ROOT_CONTEXT", () => {
    const sessionKey = createContextKey("test.trace.session.id");
    const host = ROOT_CONTEXT.setValue(sessionKey, "trace-session-42");
    const parentReference = {
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      traceFlags: 1,
    };
    const observed: {
      startSessionId?: unknown;
      startParentSpanId?: string;
      linkSessionId?: unknown;
      lateSessionId?: unknown;
    } = {};

    const telemetry = otelTelemetry({
      provider,
      mapping: {
        attributes(_span, attributes) {
          const sessionId = context.active().getValue(sessionKey);
          if ("agent.run.id" in attributes) {
            observed.startSessionId = sessionId;
            observed.startParentSpanId = trace.getSpan(context.active())?.spanContext().spanId;
          }
          if ("agent.late" in attributes) {
            observed.lateSessionId = sessionId;
          }
          return typeof sessionId === "string"
            ? { ...attributes, "vercel.session_id": sessionId }
            : attributes;
        },
        link(_span, link) {
          observed.linkSessionId = context.active().getValue(sessionKey);
          return { "agent.link.type": link.relationship };
        },
      },
    });

    const writer = context.with(ROOT_CONTEXT, () =>
      telemetry.startSpan(
        {
          type: "tool",
          operationId: "tool-1",
          name: "execute_tool lookup",
          parent: parentReference,
          attributes: { "agent.run.id": "run-1" },
          links: [{ context: parentReference, relationship: "agent.dispatch" }],
        },
        { context: host },
      ),
    );
    context.with(ROOT_CONTEXT, () => {
      writer.setAttribute("agent.late", "yes");
    });
    writer.end();

    expect(observed).toEqual({
      startSessionId: "trace-session-42",
      startParentSpanId: parentReference.spanId,
      linkSessionId: "trace-session-42",
      lateSessionId: "trace-session-42",
    });
    const [recorded] = exporter.getFinishedSpans();
    expect(recorded?.attributes["vercel.session_id"]).toBe("trace-session-42");
    expect(recorded?.attributes["agent.late"]).toBe("yes");
  });

  it("preserves caller active context for output mapping when executionContext is omitted", () => {
    const sessionKey = createContextKey("test.trace.session.id");
    const activeHost = ROOT_CONTEXT.setValue(sessionKey, "ambient-session-7");
    const telemetry = otelTelemetry({
      provider,
      mapping: {
        attributes(_span, attributes) {
          const sessionId = context.active().getValue(sessionKey);
          return typeof sessionId === "string"
            ? { ...attributes, "vercel.session_id": sessionId }
            : attributes;
        },
        link: (_span, link) => ({ "agent.link.type": link.relationship }),
      },
    });

    context.with(activeHost, () => {
      const writer = telemetry.startSpan({
        type: "tool",
        operationId: "tool-2",
        name: "execute_tool ambient",
        attributes: { "agent.run.id": "run-2" },
      });
      writer.end();
    });

    const [recorded] = exporter.getFinishedSpans();
    expect(recorded?.attributes["vercel.session_id"]).toBe("ambient-session-7");
  });
});
