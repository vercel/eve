import { beforeEach, describe, expect, it, vi } from "vitest";
import { eveGlobalRegistry } from "#shared/eve-global.js";

import { withCoreHost } from "#context/core-host.js";
import { contentFilteringProcessor } from "./content-span-processor.js";
import { registerOtelPipeline } from "./otel-registration.js";

const { registerOTel } = vi.hoisted(() => ({ registerOTel: vi.fn() }));

vi.mock("@vercel/otel", () => ({ registerOTel }));

describe("OTel registration", () => {
  beforeEach(() => {
    eveGlobalRegistry().delete("eve.otel.replay-deduplication");
  });

  it("maps eve's option names onto the ones @vercel/otel accepts", () => {
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: {
          propagators: ["tracecontext"],
          resource: { "service.version": "abc" },
          sampler: "always_on",
          spanProcessors: [],
        },
        serviceName: "weather",
      }),
    ).toThrow();

    expect(registerOTel).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: { "service.version": "abc" },
        autoDetectResources: false,
        instrumentations: [],
        propagators: expect.arrayContaining(["tracecontext", expect.any(Object)]),
        serviceName: "weather",
        traceSampler: "always_on",
      }),
    );
  });

  it("omits the sampler entirely rather than passing undefined", () => {
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({ otel: { spanProcessors: [] }, serviceName: "weather" }),
    ).toThrow(/already owns the global tracer provider/u);

    const configuration = registerOTel.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect("traceSampler" in configuration).toBe(false);
    expect(configuration["propagators"]).toEqual(["auto", expect.any(Object)]);
  });

  it("passes Vercel's automatic processor through", () => {
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({ otel: { spanProcessors: ["auto"] }, serviceName: "weather" }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)?.[0] as {
      spanProcessors: unknown[];
    };
    expect(configuration.spanProcessors[0]).toBe("auto");
  });

  it("exports a unique span to every concrete destination", () => {
    const first = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const second = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: { spanProcessors: [first, second] },
        serviceName: "weather",
      }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: { onEnd(span: unknown): void }[];
    };
    const processor = configuration.spanProcessors[0]!;
    const span = replaySpan("first");
    processor.onEnd(span);

    expect(configuration.spanProcessors).toHaveLength(1);
    expect(first.onEnd).toHaveBeenCalledExactlyOnceWith(span);
    expect(second.onEnd).toHaveBeenCalledExactlyOnceWith(span);
  });

  it("exports only the first terminal across replayed runtime registrations", () => {
    const first = filteringProcessor();
    const second = filteringProcessor();
    const winner = replaySpan("first");
    const losingReplay = replaySpan("losing replay");

    first.processor.onEnd(winner);
    second.processor.onEnd(losingReplay);

    expect(first.downstream.onEnd).toHaveBeenCalledExactlyOnceWith(winner);
    expect(second.downstream.onEnd).not.toHaveBeenCalled();
  });

  it("holds a physical child until its started parent completes", () => {
    const downstream = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    registerOTel.mockImplementation(() => undefined);
    expect(() =>
      registerOtelPipeline({
        otel: { spanProcessors: [downstream] },
        serviceName: "weather",
      }),
    ).toThrow();
    const processor = (
      registerOTel.mock.calls.at(-1)![0] as {
        spanProcessors: {
          onEnd(span: unknown): void;
          onStart(span: unknown, parentContext: unknown): void;
        }[];
      }
    ).spanProcessors[0]!;
    const parent = physicalSpan("2");
    const child = physicalSpan("3", "2");
    processor.onStart(parent, {});
    processor.onStart(child, {});
    processor.onEnd(child);
    expect(downstream.onEnd).not.toHaveBeenCalled();

    processor.onEnd(parent);
    expect(downstream.onEnd.mock.calls).toEqual([[parent], [child]]);
  });

  it("filters the private registration span from authored processors", () => {
    const downstream = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: { spanProcessors: [downstream] },
        serviceName: "weather",
      }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)?.[0] as {
      spanProcessors: {
        onEnd(span: unknown): void;
        onStart(span: unknown, parentContext: unknown): void;
      }[];
    };
    const processor = configuration.spanProcessors[0]!;
    processor.onStart({ name: "eve.otel.registration" }, {});
    processor.onEnd({ name: "eve.otel.registration" });
    processor.onStart({ name: "agent.turn" }, {});
    processor.onEnd({ name: "agent.turn" });

    expect(downstream.onStart).toHaveBeenCalledExactlyOnceWith({ name: "agent.turn" }, {});
    expect(downstream.onEnd).toHaveBeenCalledExactlyOnceWith({ name: "agent.turn" });
  });

  it("throws when the registration never reached a processor", () => {
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({ otel: { spanProcessors: [] }, serviceName: "weather" }),
    ).toThrow(/another runtime already owns/u);
  });

  it("drains held children on flush when their parent never ends", async () => {
    const { downstream, processor } = filteringProcessor();
    const parent = physicalSpan("2");
    const child = physicalSpan("3", "2");
    processor.onStart(parent, {});
    processor.onStart(child, {});
    processor.onEnd(child);
    expect(downstream.onEnd).not.toHaveBeenCalled();

    await processor.forceFlush();

    expect(downstream.onEnd).toHaveBeenCalledExactlyOnceWith(child);
    expect(downstream.forceFlush).toHaveBeenCalledOnce();
    expect(downstream.onEnd.mock.invocationCallOrder[0]).toBeLessThan(
      downstream.forceFlush.mock.invocationCallOrder[0]!,
    );
  });

  it("drains held children at shutdown", async () => {
    const { downstream, processor } = filteringProcessor();
    const parent = physicalSpan("2");
    const child = physicalSpan("3", "2");
    processor.onStart(parent, {});
    processor.onStart(child, {});
    processor.onEnd(child);

    await processor.shutdown();

    expect(downstream.onEnd).toHaveBeenCalledExactlyOnceWith(child);
    expect(downstream.shutdown).toHaveBeenCalledOnce();
  });

  it("does not re-forward drained children when the parent ends later", async () => {
    const { downstream, processor } = filteringProcessor();
    const parent = physicalSpan("2");
    const child = physicalSpan("3", "2");
    processor.onStart(parent, {});
    processor.onStart(child, {});
    processor.onEnd(child);
    await processor.forceFlush();

    processor.onEnd(parent);

    expect(downstream.onEnd.mock.calls).toEqual([[child], [parent]]);
  });

  it("releases held children once one stuck parent exceeds the pending cap", () => {
    const { downstream, processor } = filteringProcessor();
    const parent = physicalSpan("2");
    processor.onStart(parent, {});
    const overflow = 10_001;
    for (let index = 0; index < overflow; index += 1) {
      const child = {
        parentSpanContext: { spanId: "2".repeat(16), traceId: "1".repeat(32) },
        spanContext: () => ({
          spanId: index.toString(16).padStart(16, "0"),
          traceId: "1".repeat(32),
        }),
      };
      processor.onStart(child, {});
      processor.onEnd(child);
    }

    expect(downstream.onEnd).toHaveBeenCalledTimes(overflow);
  });

  it("wires OtelConfiguration.redactSpanAttributes across concrete destinations once per span", () => {
    const first = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const second = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const redactSpanAttributes = vi.fn(
      (key: string, value: unknown, { spanName }: { readonly spanName: string }) => {
        if (spanName === "tool.run" && key === "secret") return undefined;
        if (key === "email") return "[redacted]";
        return value as string;
      },
    );
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: { redactSpanAttributes, spanProcessors: [first, second] },
        serviceName: "weather",
      }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: { onEnd(span: unknown): void }[];
    };
    const processor = configuration.spanProcessors[0]!;
    processor.onEnd({
      attributes: { email: "ada@example.com", ok: "yes", secret: "top-secret" },
      name: "tool.run",
      spanContext: () => ({ spanId: "9".repeat(16), traceId: "1".repeat(32) }),
    });

    expect(redactSpanAttributes).toHaveBeenCalledTimes(6);
    expect((first.onEnd.mock.calls[0]![0] as { attributes: unknown }).attributes).toEqual({
      email: "[redacted]",
      ok: "yes",
    });
    expect((second.onEnd.mock.calls[0]![0] as { attributes: unknown }).attributes).toEqual({
      email: "[redacted]",
      ok: "yes",
    });
  });

  it("evaluates destination exportPolicy before global redactSpanAttributes", () => {
    const downstream = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    const policyProcessor = contentFilteringProcessor(downstream, {
      span: ({ attributes }) => ({ emit: attributes["customer.id"] !== "do-not-export" }),
    });
    const redactSpanAttributes = vi.fn((key: string, value: unknown) =>
      key === "customer.id" ? "[redacted]" : (value as string),
    );
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: { redactSpanAttributes, spanProcessors: [policyProcessor] },
        serviceName: "weather",
      }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: { onEnd(span: unknown): void }[];
    };
    configuration.spanProcessors[0]!.onEnd({
      attributes: { "customer.id": "do-not-export", payload: "private" },
      name: "tool.run",
      spanContext: () => ({ spanId: "9".repeat(16), traceId: "1".repeat(32) }),
    });

    expect(downstream.onEnd).not.toHaveBeenCalled();
  });

  it("inserts an in-place redacting processor ahead of 'auto' span processors", () => {
    registerOTel.mockImplementation(() => undefined);

    expect(() =>
      registerOtelPipeline({
        otel: {
          redactSpanAttributes: (key, value) =>
            key === "secret" ? undefined : key === "email" ? "[redacted]" : value,
          spanProcessors: ["auto"],
        },
        serviceName: "weather",
      }),
    ).toThrow();

    const configuration = registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: ({ onEnd(span: unknown): void } | string)[];
    };
    expect(configuration.spanProcessors).toHaveLength(2);
    expect(configuration.spanProcessors[1]).toBe("auto");
    const span = {
      attributes: { email: "ada@example.com", ok: "yes", secret: "sk-123" } as Record<
        string,
        unknown
      >,
      name: "tool.run",
    };
    (configuration.spanProcessors[0] as { onEnd(s: unknown): void }).onEnd(span);
    expect(span.attributes).toEqual({ email: "[redacted]", ok: "yes" });
  });

  it("falls back to CoreHost.telemetry.redactSpanAttributes when OtelConfiguration omits one", () => {
    const downstream = {
      forceFlush: vi.fn(async () => {}),
      onEnd: vi.fn(),
      onStart: vi.fn(),
      shutdown: vi.fn(async () => {}),
    };
    registerOTel.mockImplementation(() => undefined);

    withCoreHost(
      {
        telemetry: {
          recordErrorOnActiveSpan: () => {},
          redactSpanAttributes: (key, value) => (key === "token" ? undefined : value),
        },
      },
      () => {
        expect(() =>
          registerOtelPipeline({
            otel: { spanProcessors: [downstream] },
            serviceName: "weather",
          }),
        ).toThrow();
      },
    );

    const configuration = registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: { onEnd(span: unknown): void }[];
    };
    configuration.spanProcessors[0]!.onEnd({
      attributes: { ok: "yes", token: "bearer-secret" },
      name: "http.request",
      spanContext: () => ({ spanId: "8".repeat(16), traceId: "1".repeat(32) }),
    });

    expect((downstream.onEnd.mock.calls[0]![0] as { attributes: unknown }).attributes).toEqual({
      ok: "yes",
    });
  });
});

function filteringProcessor() {
  const downstream = {
    forceFlush: vi.fn(async () => {}),
    onEnd: vi.fn(),
    onStart: vi.fn(),
    shutdown: vi.fn(async () => {}),
  };
  registerOTel.mockImplementation(() => undefined);
  expect(() =>
    registerOtelPipeline({
      otel: { spanProcessors: [downstream] },
      serviceName: "weather",
    }),
  ).toThrow();
  const processor = (
    registerOTel.mock.calls.at(-1)![0] as {
      spanProcessors: {
        forceFlush(): Promise<void>;
        onEnd(span: unknown): void;
        onStart(span: unknown, parentContext: unknown): void;
        shutdown(): Promise<void>;
      }[];
    }
  ).spanProcessors[0]!;
  return { downstream, processor };
}

function replaySpan(marker: string) {
  return {
    marker,
    spanContext: () => ({ spanId: "2".repeat(16), traceId: "1".repeat(32) }),
  };
}

function physicalSpan(spanId: string, parentSpanId?: string) {
  const traceId = "1".repeat(32);
  return {
    parentSpanContext:
      parentSpanId === undefined ? undefined : { spanId: parentSpanId.repeat(16), traceId },
    spanContext: () => ({ spanId: spanId.repeat(16), traceId }),
  };
}
