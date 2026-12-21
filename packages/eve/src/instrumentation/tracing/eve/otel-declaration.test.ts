import type {
  SpanExporter,
  SpanProcessor,
} from "#instrumentation/tracing/eve/otel-configuration.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  agentRunsIntegration,
  collectOtelPipeline,
  isOtelDeclaration,
  managedOtelIntegration,
  otel,
  otelIntegration,
} from "#instrumentation/tracing/eve/otel-declaration.js";

function processor(): SpanProcessor {
  return {
    forceFlush: async () => undefined,
    onEnd: () => undefined,
    onStart: () => undefined,
    shutdown: async () => undefined,
  };
}

function exporter(): SpanExporter {
  return {
    export: (_spans, resultCallback) => {
      resultCallback({ code: 0 });
    },
    shutdown: async () => undefined,
  };
}

function testSpan(attributes: Record<string, unknown>): never {
  return {
    attributes,
    name: "agent.step",
    spanContext: () => ({ spanId: "span", traceId: "trace" }),
  } as never;
}

describe("otel", () => {
  it("declares settings without registering anything", () => {
    const declaration = otel({ sampler: "always_on" });
    expect(isOtelDeclaration(declaration)).toBe(true);
    expect(isOtelDeclaration({ options: {} })).toBe(false);
  });
});

describe("otelIntegration", () => {
  it("wraps an exporter in a batching processor, after any declared ones", () => {
    const first = processor();
    const integration = otelIntegration({
      spanProcessors: [first],
      traceExporter: exporter(),
    });

    expect(integration.spanProcessors).toHaveLength(2);
    expect(integration.spanProcessors[0]).toBe(first);
  });

  it("rejects removed destination content options", () => {
    expect(() => otelIntegration({ recordInputs: false } as never)).toThrow(
      /no longer support `recordInputs` or `recordOutputs`/u,
    );
    expect(() => managedOtelIntegration({ recordOutputs: false } as never)).toThrow(
      /use an `exportPolicy` span decision/iu,
    );
    expect(() => agentRunsIntegration({ recordInputs: false } as never)).toThrow(
      /use an `exportPolicy` span decision/iu,
    );
  });
});

describe("destination export policy", () => {
  it("does not redact content unless the export pipeline requests it", () => {
    let visibleAttributes: Readonly<Record<string, unknown>> | undefined;
    const integration = otelIntegration({
      exportPolicy: {
        span: ({ attributes }) => {
          visibleAttributes = attributes;
          return { emit: true };
        },
      },
      spanProcessors: [processor()],
    });

    const spanProcessor = integration.spanProcessors[0];
    if (spanProcessor === undefined || spanProcessor === "auto") throw new Error("Expected policy");
    spanProcessor.onEnd(
      testSpan({
        "agent.channel.audience": "private",
        "gen_ai.input.messages": "private input",
      }),
    );

    expect(visibleAttributes).toHaveProperty("gen_ai.input.messages", "private input");
  });

  it("runs export policy arrays in declaration order", () => {
    let visibleAttributes: Readonly<Record<string, unknown>> | undefined;
    const integration = otelIntegration({
      exportPolicy: [
        {
          span: ({ audience }) =>
            audience === "public" ? { emit: true } : { redact: true, inputs: true },
        },
        {
          span: ({ attributes }) => {
            visibleAttributes = attributes;
            return { emit: true };
          },
        },
      ],
      spanProcessors: [processor()],
    });

    const spanProcessor = integration.spanProcessors[0];
    if (spanProcessor === undefined || spanProcessor === "auto") throw new Error("Expected policy");
    spanProcessor.onEnd(
      testSpan({
        "agent.channel.audience": "private",
        "gen_ai.input.messages": "private input",
      }),
    );

    expect(visibleAttributes).toEqual({ "agent.channel.audience": "private" });
  });
});

describe("collectOtelPipeline", () => {
  it("reports nothing declared when nothing did", () => {
    expect(collectOtelPipeline([]).declared).toBe(false);
    expect(collectOtelPipeline([{ not: "a declaration" }]).declared).toBe(false);
  });

  it("concatenates destinations in declaration order", () => {
    const [first, second, third] = [processor(), processor(), processor()];
    const collected = collectOtelPipeline([
      otelIntegration({
        spanProcessors: [first, second],
      }),
      otelIntegration({ spanProcessors: [third] }),
      otel(),
    ]);

    expect(collected.declared).toBe(true);
    expect(collected.configuration.spanProcessors).toStrictEqual([first, second, third]);
  });

  it("is declared by a destination alone, with no otel() beside it", () => {
    const collected = collectOtelPipeline([otelIntegration({ spanProcessors: [processor()] })]);

    expect(collected.declared).toBe(true);
    expect(collected.settings).toStrictEqual({
      functionId: undefined,
      traceChannelRequests: false,
    });
  });

  it("carries the singletons onto the pipeline and the rest onto the settings", () => {
    const collected = collectOtelPipeline([
      otel({
        functionId: "weather",
        propagators: ["tracecontext"],
        resource: { "service.version": "abc" },
        sampler: "always_on",
        traceChannelRequests: true,
      }),
    ]);

    expect(collected.configuration).toMatchObject({
      propagators: ["tracecontext"],
      resource: { "service.version": "abc" },
      sampler: "always_on",
    });
    expect(collected.settings).toStrictEqual({
      functionId: "weather",
      traceChannelRequests: true,
    });
  });

  it("refuses a second otel() rather than picking one", () => {
    expect(() =>
      collectOtelPipeline([otel({ sampler: "always_on" }), otel({ sampler: "always_off" })]),
    ).toThrow(/declares `otel\(\)` more than once/u);
  });

  it("passes declared instrumentations onto the pipeline", () => {
    const instrumentation = { name: "test-instrumentation" };
    const collected = collectOtelPipeline([otel({ instrumentations: [instrumentation] })]);

    expect(collected.configuration.instrumentations).toStrictEqual([instrumentation]);
  });

  it("carries redactSpanAttributes from otel() onto OtelConfiguration", () => {
    const redactSpanAttributes = (
      key: string,
      value: string | number | boolean | readonly string[] | readonly number[] | readonly boolean[],
    ) => (key === "secret" ? undefined : value);
    const collected = collectOtelPipeline([otel({ redactSpanAttributes })]);

    expect(collected.configuration.redactSpanAttributes).toBe(redactSpanAttributes);
  });
});

describe("collectOtelPipeline env OTLP fallback", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("constructs no processor when no exporter, processor, or OTEL_EXPORTER_OTLP_* env is set", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "");
    expect(collectOtelPipeline([otelIntegration()]).configuration.spanProcessors).toHaveLength(0);
  });

  it("builds one batching OTLP exporter from OTEL_EXPORTER_OTLP_ENDPOINT when no destination exports traces", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://otel.example.com/");
    vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "x-api-key=abc%20123");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "http/json");
    const collected = collectOtelPipeline([otelIntegration(), otelIntegration()]);
    expect(collected.configuration.spanProcessors).toHaveLength(1);
  });

  it("does not add an env exporter when another destination already exports traces", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://otel.example.com/v1/traces");
    const collected = collectOtelPipeline([
      otelIntegration({ spanProcessors: [processor()] }),
      otelIntegration({ runtimeContext: () => ({ env: "prod" }) }),
      otelIntegration(),
    ]);
    expect(collected.configuration.spanProcessors).toHaveLength(1);
  });

  it("does not silently start exporting traces for runtimeContext-only or metrics-only destinations", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://otel.example.com/v1/traces");
    const reader = { forceFlush: async () => undefined, shutdown: async () => undefined };
    expect(
      collectOtelPipeline([otelIntegration({ runtimeContext: () => ({ team: "eng" }) })])
        .configuration.spanProcessors,
    ).toHaveLength(0);
    expect(
      collectOtelPipeline([otelIntegration({ metricReaders: [reader] })]).configuration
        .spanProcessors,
    ).toHaveLength(0);
  });

  it("still adds the env OTLP exporter when only eve-managed integrations are seeded alongside otelIntegration()", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://otel.example.com");
    const collected = collectOtelPipeline([
      agentRunsIntegration(),
      managedOtelIntegration({ spanProcessors: [processor()] }),
      otelIntegration(),
    ]);
    expect(collected.configuration.spanProcessors).toHaveLength(3);
  });

  it("skips the env OTLP fallback when OTEL_EXPORTER_OTLP_PROTOCOL is grpc or unsupported", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4317");
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const collected = collectOtelPipeline([otelIntegration()]);
      expect(collected.configuration.spanProcessors).toHaveLength(0);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
