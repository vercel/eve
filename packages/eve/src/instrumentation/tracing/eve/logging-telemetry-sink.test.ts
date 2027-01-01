import { context as apiContext, SpanStatusCode, trace as apiTrace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { withCapture } from "@vercel/agent-runs/otel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { withCoreHost } from "#context/core-host.js";
import { formatError } from "#context/logging.js";
import { setActiveSpanAttributeRedactor } from "#instrumentation/tracing/eve/content-span-processor.js";
import {
  eveLoggingTelemetrySink,
  recordErrorOnSpan,
} from "#instrumentation/tracing/eve/logging-telemetry-sink.js";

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

  it("redacts secrets in error messages and stacks passed to setStatus and recordException", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("http-call");
    const error = new Error(
      "upstream 401 for Authorization: Bearer sk-live-secret-12345 on https://api.example.test/?sig=signed-secret",
    );
    error.stack = `Error: upstream 401 for Authorization: Bearer sk-live-secret-12345\n    at fetchToken (file:///app/client.ts:12:3)`;

    setActiveSpanAttributeRedactor((_key, value) =>
      typeof value === "string"
        ? value
            .replace(/Bearer\s+\S+/g, "Bearer [redacted]")
            .replace(/sig=[^\s&]+/g, "sig=[redacted]")
        : value,
    );
    try {
      recordErrorOnSpan(span, error);
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    span.end();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(finished?.status.message).toContain("Bearer [redacted]");
    expect(finished?.status.message).toContain("sig=[redacted]");
    expect(finished?.status.message).not.toContain("sk-live-secret-12345");
    expect(finished?.status.message).not.toContain("signed-secret");

    const [event] = finished?.events ?? [];
    expect(event?.name).toBe("exception");
    expect(event?.attributes?.["exception.message"]).toContain("Bearer [redacted]");
    expect(event?.attributes?.["exception.message"]).not.toContain("sk-live-secret-12345");
    expect(event?.attributes?.["exception.stacktrace"]).toContain("Bearer [redacted]");
    expect(event?.attributes?.["exception.stacktrace"]).not.toContain("sk-live-secret-12345");
  });

  it("redacts formatted errors and fails closed when the span attribute redactor drops or throws", () => {
    const formattedSpan = provider.getTracer("logging-sink-test").startSpan("formatted-error-span");
    const throwingSpan = provider.getTracer("logging-sink-test").startSpan("throwing-redactor");

    withCoreHost(
      {
        telemetry: {
          ...eveLoggingTelemetrySink,
          redactSpanAttributes: (key, value, { spanName }) => {
            if (spanName === "throwing-redactor") throw new Error("redactor crashed");
            if (key === "exception.stacktrace") return undefined;
            if (typeof value === "string") {
              return value.replace(/sk-[a-z0-9-]+/g, "[redacted]");
            }
            return value;
          },
        },
      },
      () => {
        apiContext.with(apiTrace.setSpan(apiContext.active(), formattedSpan), () => {
          eveLoggingTelemetrySink.recordErrorOnActiveSpan("formatted failed", {
            error: {
              detail: "Error: raw sk-formatted-secret\n    at step (file:///app/step.ts:1:1)",
              errorId: "err-1",
              message: "provider rejected key sk-formatted-secret",
              name: "ProviderError",
            },
          });
        });
        apiContext.with(apiTrace.setSpan(apiContext.active(), throwingSpan), () => {
          eveLoggingTelemetrySink.recordErrorOnActiveSpan("raw failed", {
            error: new Error("raw sk-throw-secret"),
          });
        });
      },
    );
    formattedSpan.end();
    throwingSpan.end();

    const [formattedFinished, throwingFinished] = exporter.getFinishedSpans();
    expect(formattedFinished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(formattedFinished?.status.message).toBe("provider rejected key [redacted]");
    expect(formattedFinished?.events[0]?.attributes).toEqual({
      "exception.message": "provider rejected key [redacted]",
      "exception.type": "ProviderError",
    });

    expect(throwingFinished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(throwingFinished?.status.message).toBeUndefined();
    expect(throwingFinished?.events).toEqual([]);
  });

  it("omits exception.type when the redactor drops it without restoring a default Error type", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("drop-type-span");

    setActiveSpanAttributeRedactor((key, value) => (key === "exception.type" ? undefined : value));
    try {
      recordErrorOnSpan(span, new TypeError("safe message"));
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    span.end();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(finished?.status.message).toBe("safe message");
    expect(finished?.events).toHaveLength(1);
    expect(finished?.events[0]?.attributes).not.toHaveProperty("exception.type");
    expect(finished?.events[0]?.attributes?.["exception.message"]).toBe("safe message");
  });

  it("redacts secrets past the truncation boundary before clipping and drops already-clipped details", () => {
    const secret = "tok_exact_boundary_secret_value_012345678";
    const boundaryMessage = `${"a".repeat(4_050)}${secret} trailing`;
    const rawSpan = provider.getTracer("logging-sink-test").startSpan("boundary-raw");
    const formattedSpan = provider.getTracer("logging-sink-test").startSpan("boundary-formatted");
    const clippedRawSpan = provider.getTracer("logging-sink-test").startSpan("clipped-raw");

    const rawError = new Error(boundaryMessage);
    rawError.stack = `Error: ${boundaryMessage}\n    at call (file:///app/client.ts:1:1)`;

    const clippedRawError = new Error("short message") as Error & { payload: string };
    clippedRawError.payload = `${"p".repeat(9_000)}${secret}`;

    setActiveSpanAttributeRedactor((_key, value) =>
      typeof value === "string" ? value.replaceAll(secret, "[redacted]") : value,
    );
    try {
      recordErrorOnSpan(rawSpan, rawError);
      apiContext.with(apiTrace.setSpan(apiContext.active(), formattedSpan), () => {
        eveLoggingTelemetrySink.recordErrorOnActiveSpan("formatted boundary", {
          error: {
            detail: `${"d".repeat(8_200)}${secret}<…truncated>`,
            errorId: "err-boundary",
            message: boundaryMessage,
            name: "BoundaryError",
          },
        });
      });
      recordErrorOnSpan(clippedRawSpan, clippedRawError);
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    rawSpan.end();
    formattedSpan.end();
    clippedRawSpan.end();

    const [rawFinished, formattedFinished, clippedRawFinished] = exporter.getFinishedSpans();

    expect(rawFinished?.status.message?.length).toBeLessThanOrEqual(4_096);
    expect(rawFinished?.status.message).toContain("[redacted]");
    expect(rawFinished?.status.message).not.toContain(secret.slice(0, 16));
    expect(rawFinished?.events[0]?.attributes?.["exception.message"]).toContain("[redacted]");
    expect(rawFinished?.events[0]?.attributes?.["exception.message"]).not.toContain(
      secret.slice(0, 16),
    );
    expect(rawFinished?.events[0]?.attributes?.["exception.stacktrace"]).toContain("[redacted]");
    expect(rawFinished?.events[0]?.attributes?.["exception.stacktrace"]).not.toContain(
      secret.slice(0, 16),
    );

    expect(formattedFinished?.status.message?.length).toBeLessThanOrEqual(4_096);
    expect(formattedFinished?.status.message).toContain("[redacted]");
    expect(formattedFinished?.status.message).not.toContain(secret.slice(0, 16));
    expect(formattedFinished?.events[0]?.attributes?.["exception.message"]).toContain("[redacted]");
    expect(formattedFinished?.events[0]?.attributes?.["exception.message"]).not.toContain(
      secret.slice(0, 16),
    );
    expect(formattedFinished?.events[0]?.attributes).not.toHaveProperty("exception.stacktrace");

    expect(clippedRawFinished?.events[0]?.attributes?.["exception.message"]).toBe("short message");
    expect(clippedRawFinished?.events[0]?.attributes).not.toHaveProperty("exception.stacktrace");
  });

  it("drops nested-clipped details produced by real formatError() when a redactor is active", () => {
    const secret = `tok_${"s".repeat(101)}`;
    const error = new Error("short failure") as Error & { payload: string };
    error.stack = "Error: short failure\n    at handler (file:///app/handler.ts:1:1)";
    error.payload = `${"f".repeat(8_120)}${secret}`;

    const span = provider.getTracer("logging-sink-test").startSpan("real-format-error-clipped");
    withCoreHost({ telemetry: eveLoggingTelemetrySink }, () => {
      setActiveSpanAttributeRedactor((_key, value) =>
        typeof value === "string" ? value.replaceAll(secret, "[redacted]") : value,
      );
      try {
        const formatted = formatError(error);
        apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
          eveLoggingTelemetrySink.recordErrorOnActiveSpan("operation failed", { error: formatted });
        });
      } finally {
        setActiveSpanAttributeRedactor(undefined);
      }
    });
    span.end();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(finished?.events[0]?.attributes?.["exception.message"]).toBe("Error: short failure");
    expect(finished?.events[0]?.attributes).not.toHaveProperty("exception.stacktrace");
    expect(JSON.stringify(finished?.events ?? [])).not.toContain(secret.slice(0, 16));
  });

  it("bounds string elements inside array values returned by redactSpanAttributes after redaction", () => {
    const secret = "tok_event_array_secret_9876543210";
    const oversized = `${"x".repeat(5_000)}${secret}${"y".repeat(15_000)}`;
    const span = provider.getTracer("logging-sink-test").startSpan("array-redactor-span");

    setActiveSpanAttributeRedactor((_key, value) =>
      typeof value === "string" ? [value.replaceAll(secret, "[redacted]")] : value,
    );
    try {
      apiContext.with(apiTrace.setSpan(apiContext.active(), span), () => {
        eveLoggingTelemetrySink.recordErrorOnActiveSpan("event with array redaction", {
          payload: oversized,
        });
      });
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    span.end();

    const [finished] = exporter.getFinishedSpans();
    const returned = finished?.events[0]?.attributes?.["payload"];
    expect(Array.isArray(returned)).toBe(true);
    expect(returned).toHaveLength(1);
    expect((returned as string[])[0]!.length).toBeLessThanOrEqual(1_024);
    expect((returned as string[])[0]).not.toContain(secret.slice(0, 12));
  });

  it("keeps recordOutputs=false omitting error status messages and exception events", () => {
    const span = provider.getTracer("logging-sink-test").startSpan("redacted-outputs-span");
    const captureContext = withCapture(apiTrace.setSpan(apiContext.active(), span), {
      emit: true,
      recordInputs: false,
      recordOutputs: false,
    });

    setActiveSpanAttributeRedactor((_key, value) => value);
    try {
      apiContext.with(captureContext, () => {
        recordErrorOnSpan(span, new Error("never export this error"));
      });
    } finally {
      setActiveSpanAttributeRedactor(undefined);
    }
    span.end();

    const [finished] = exporter.getFinishedSpans();
    expect(finished?.status.code).toBe(SpanStatusCode.ERROR);
    expect(finished?.status.message).toBeUndefined();
    expect(finished?.events).toEqual([]);
  });
});
