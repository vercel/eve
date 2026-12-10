import { afterEach, describe, expect, it, vi } from "vitest";

import { contentFilteringProcessor } from "#instrumentation/tracing/eve/content-span-processor.js";
import {
  createLocalTracesProcessor,
  resolveLocalTracesExportPolicy,
} from "#instrumentation/tracing/local/traces.js";
import { localTraces } from "#public/instrumentation/otel.js";

vi.mock("#instrumentation/tracing/local/trace-span-processor.js", () => ({
  LocalTraceSpanProcessor: class {
    async forceFlush(): Promise<void> {}
    onEnd(): void {}
    onStart(): void {}
    async shutdown(): Promise<void> {}
  },
}));

vi.mock("#instrumentation/tracing/local/trace-retention.js", () => ({
  requestLocalTraceStorePrune: vi.fn(),
  resolveLocalTraceRetentionSettings: () => ({
    enabled: true,
    maxAgeMs: 1,
    maxTotalBytes: 1,
    retainCount: 1,
  }),
}));

function agentSpan(sessionId: string, traceId: string): unknown {
  return {
    attributes: { "gen_ai.conversation.id": sessionId },
    spanContext: () => ({ traceId }),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createLocalTracesProcessor", () => {
  it("reports whether the released session owned any traces", async () => {
    const spool = createLocalTracesProcessor({ appRoot: "/tmp/eve-local-traces-test" });
    spool.onStart(agentSpan("session-one", "a".repeat(32)), undefined);

    await expect(spool.releaseConversation("child-one")).resolves.toBe(false);
    await expect(spool.releaseConversation("session-one")).resolves.toBe(true);
    await expect(spool.releaseConversation("session-one")).resolves.toBe(false);
  });

  it("is inert outside a development worker", async () => {
    vi.stubEnv("EVE_DEV_WORKER_APP_ROOT", undefined);
    const [processor] = localTraces().spanProcessors;
    if (processor === undefined || processor === "auto") throw new Error("Expected a processor.");

    expect(() => processor.onEnd(agentSpan("session-one", "a".repeat(32)))).not.toThrow();
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    await expect(processor.shutdown()).resolves.toBeUndefined();
  });
});

describe("resolveLocalTracesExportPolicy", () => {
  it("preserves the authored policy by default", () => {
    const exportPolicy = { span: () => ({ emit: true }) } as const;

    expect(resolveLocalTracesExportPolicy(exportPolicy)).toBe(exportPolicy);
  });

  it("preserves the authored policy when EVE_TRACES_CONTENT=on", () => {
    vi.stubEnv("EVE_TRACES_CONTENT", "on");
    const exportPolicy = { span: () => ({ emit: true }) } as const;

    expect(resolveLocalTracesExportPolicy(exportPolicy)).toBe(exportPolicy);
  });

  it("prepends full redaction when EVE_TRACES_CONTENT=off", () => {
    vi.stubEnv("EVE_TRACES_CONTENT", "off");
    let visibleAttributes: Readonly<Record<string, unknown>> | undefined;
    const exportPolicy = resolveLocalTracesExportPolicy({
      span: ({ attributes }) => {
        visibleAttributes = attributes;
        return { emit: true };
      },
    });

    contentFilteringProcessor(
      {
        forceFlush: async () => undefined,
        onEnd: () => undefined,
        onStart: () => undefined,
        shutdown: async () => undefined,
      },
      exportPolicy,
    ).onEnd({
      attributes: {
        "ai.response.text": "private output",
        "gen_ai.input.messages": "private input",
      },
      spanContext: () => ({ spanId: "span", traceId: "trace" }),
    } as never);

    expect(visibleAttributes).toEqual({});
  });
});
