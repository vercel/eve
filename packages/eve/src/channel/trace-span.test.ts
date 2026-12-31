import {
  SpanStatusCode,
  trace,
  type Span,
  type Tracer,
  type TracerProvider,
} from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { traceChannelSpan } from "#channel/trace-span.js";

interface RecordedSpan {
  readonly attributes: Record<string, unknown>;
  ended: boolean;
  readonly name: string;
  status?: { readonly code: SpanStatusCode };
}

function installRecorder() {
  const spans: RecordedSpan[] = [];
  const asSpan = (value: object): Span => value as Span;
  const asTracer = (value: object): Tracer => value as Tracer;
  const tracer = asTracer({
    startActiveSpan(name: string, options: unknown, fn?: unknown) {
      const callback = (typeof options === "function" ? options : fn) as (span: Span) => unknown;
      const opts = typeof options === "object" && options !== null ? options : {};
      const recorded: RecordedSpan = {
        attributes: { ...(opts as { attributes?: Record<string, unknown> }).attributes },
        ended: false,
        name,
      };
      spans.push(recorded);
      const span = asSpan({
        end() {
          recorded.ended = true;
        },
        setStatus(status: { readonly code: SpanStatusCode }) {
          recorded.status = status;
          return span;
        },
      });
      return callback(span);
    },
    startSpan() {
      throw new Error("unused");
    },
  });
  const provider: TracerProvider = {
    getTracer: () => tracer,
  };
  trace.setGlobalTracerProvider(provider);
  return spans;
}

describe("traceChannelSpan", () => {
  afterEach(() => {
    trace.disable();
  });

  it("records operation/resource attributes, strips undefined values, and marks OK on resolve", async () => {
    const spans = installRecorder();
    const result = await traceChannelSpan(
      "board.wake.send",
      { "board.key": "general", "board.optional": undefined, "board.targets": 2 },
      async () => "sent",
    );

    expect(result).toBe("sent");
    expect(spans).toEqual([
      {
        attributes: {
          "board.key": "general",
          "board.targets": 2,
          "operation.name": "board.wake.send",
          "resource.name": "board.wake.send",
        },
        ended: true,
        name: "board.wake.send",
        status: { code: SpanStatusCode.OK },
      },
    ]);
  });

  it("marks ERROR, ends the span, and rethrows when the callback rejects", async () => {
    const spans = installRecorder();
    await expect(
      traceChannelSpan("board.wake.pull", { "board.key": "general" }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      ended: true,
      name: "board.wake.pull",
      status: { code: SpanStatusCode.ERROR },
    });
  });
});
