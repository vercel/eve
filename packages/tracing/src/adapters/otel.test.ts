import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { otelTelemetry } from "./otel.js";

describe("otelTelemetry live recording span", () => {
  let manager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
  });

  afterEach(() => {
    manager.disable();
    context.disable();
  });

  it("exposes the recording Span inside run() and drops it after end()", () => {
    const attributes = new Map<string, unknown>();
    const recorded = {
      isRecording: () => true,
      spanContext: () => ({
        isRemote: false,
        spanId: "1111111111111111",
        traceFlags: 1,
        traceId: "11111111111111111111111111111111",
      }),
      setAttribute: (k: string, v: unknown) => {
        attributes.set(k, v);
      },
      addEvent: () => {},
      recordException: () => {},
      setStatus: () => {},
      end: () => {},
    };
    const telemetry = otelTelemetry({
      provider: {
        getTracer: () => ({
          startSpan: () => recorded,
        }),
      } as never,
    });
    const writer = telemetry.startSpan({
      attributes: {},
      name: "execute_tool demo",
      operationId: "call_1",
      type: "tool",
    });

    telemetry.run(
      {
        capture: { emit: true, recordInputs: true, recordOutputs: true },
        reference: writer.reference,
        type: "tool",
      },
      () => {
        const active = trace.getActiveSpan();
        expect(active?.isRecording()).toBe(true);
        active?.setAttribute("demo.tier", "gold");
      },
    );
    expect(attributes.get("demo.tier")).toBe("gold");

    writer.end();
    telemetry.run(
      {
        capture: { emit: true, recordInputs: true, recordOutputs: true },
        reference: writer.reference,
        type: "tool",
      },
      () => {
        expect(trace.getActiveSpan()?.isRecording()).toBe(false);
      },
    );
  });
});
