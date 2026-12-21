import { context as apiContext, trace as apiTrace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { withCoreHost } from "#context/core-host.js";
import { setActiveSpanAttributeRedactor } from "#instrumentation/tracing/eve/content-span-processor.js";
import { eveLoggingTelemetrySink } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";

describe("eveLoggingTelemetrySink", () => {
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
  });

  afterEach(async () => {
    apiContext.disable();
    manager.disable();
    await provider.shutdown();
  });

  it("bounds span event message length, field count, and serialized field sizes", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("test-span");
    const fields: Record<string, unknown> = {
      count: 42,
      nested: { payload: "n".repeat(2_000) },
      ok: true,
      oversized: "x".repeat(2_000),
    };
    for (let i = 0; i < 40; i += 1) {
      fields[`extra_${i}`] = `value_${i}`;
    }

    apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
      eveLoggingTelemetrySink.recordErrorOnActiveSpan("m".repeat(1_000), fields);
    });
    span.end();

    const [finished] = exporter.getFinishedSpans();
    const [event] = finished?.events ?? [];
    expect(event).toBeDefined();
    expect(event!.name.length).toBeLessThanOrEqual(512);

    const attrs = event!.attributes ?? {};
    expect(Object.keys(attrs)).toHaveLength(32);
    expect(attrs["count"]).toBe(42);
    expect(attrs["ok"]).toBe(true);
    expect(typeof attrs["oversized"]).toBe("string");
    expect((attrs["oversized"] as string).length).toBeLessThanOrEqual(1024);
    expect(typeof attrs["nested"]).toBe("string");
    expect((attrs["nested"] as string).length).toBeLessThanOrEqual(1024);
  });

  it("never throws when logging circular objects, bigints, symbols, or functions on an active span", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("unserializable-span");
    const circular: Record<string, unknown> = { ok: true };
    circular["self"] = circular;

    expect(() =>
      apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
        eveLoggingTelemetrySink.recordErrorOnActiveSpan("unserializable fields", {
          bigintValue: 123n,
          circular,
          fn: function sampleHandler() {},
          sym: Symbol("marker"),
        });
      }),
    ).not.toThrow();
    span.end();

    const [finished] = exporter.getFinishedSpans();
    const [event] = finished?.events ?? [];
    expect(event).toBeDefined();
    const attrs = event!.attributes ?? {};
    expect(attrs["bigintValue"]).toBe("123");
    expect(attrs["sym"]).toBe("Symbol(marker)");
    expect(attrs["fn"]).toBe("[Function sampleHandler]");
    expect(typeof attrs["circular"]).toBe("string");
  });

  it("applies CoreHost.telemetry.redactSpanAttributes to span event fields and fails closed on throw", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("sensitive-span");

    withCoreHost(
      {
        telemetry: {
          ...eveLoggingTelemetrySink,
          redactSpanAttributes: (key, value, { spanName }) => {
            if (spanName === "sensitive-span" && key === "secret") return undefined;
            if (key === "email") return "[redacted]";
            if (key === "broken") throw new Error("boom");
            return value;
          },
        },
      },
      () => {
        apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
          eveLoggingTelemetrySink.recordErrorOnActiveSpan("redacted event", {
            broken: "do-not-leak",
            email: "ada@example.com",
            ok: true,
            secret: "sk-secret",
          });
        });
      },
    );
    span.end();

    const [finished] = exporter.getFinishedSpans();
    const [event] = finished?.events ?? [];
    expect(event?.attributes).toEqual({
      email: "[redacted]",
      ok: true,
    });
  });

  it("applies the active OTel redactSpanAttributes callback when CoreHost omits one", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("authored-redactor");
    setActiveSpanAttributeRedactor((key, value) => (key === "email" ? "[redacted]" : value));
    try {
      apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
        eveLoggingTelemetrySink.recordErrorOnActiveSpan("redacted event", {
          email: "ada@example.com",
          ok: true,
        });
      });
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    span.end();

    const [finished] = exporter.getFinishedSpans();
    const [event] = finished?.events ?? [];
    expect(event?.attributes).toEqual({
      email: "[redacted]",
      ok: true,
    });
  });
});
