import { describe, expect, it, vi } from "vitest";

import { defineInstrumentation } from "#public/instrumentation/index.js";

describe("defineInstrumentation", () => {
  it("brands a provider-shaped declaration", () => {
    const provider = defineInstrumentation({
      events: {
        "session.started"(event) {
          void event.sessionId;
        },
      },
    });

    expect(isInstrumentationProvider(provider)).toBe(true);
  });

  it("preserves a provider trace policy", () => {
    const tracePolicy = ({ audience }: { audience: string }) => ({
      emit: true as const,
      recordInputs: audience === "public",
      recordOutputs: false,
    });
    const provider = defineInstrumentation({ tracePolicy });

    expect(provider.tracePolicy).toBe(tracePolicy);
  });

  it("infers terminal handler events from union-typed discriminants", () => {
    const provider = defineInstrumentation({
      events: {
        "call.settled": (event) => void [event.acceptedAtMs, event.errorCode, event.outcome],
        "session.ended": (event) => void event.sessionId,
        "model.settled": (event) => void event.scope,
        "memory.operation.settled": (event) => {
          if (event.outcome === "completed") void event.outputRecords;
        },
        "turn.settled": (event) => void [event.error, event.scheduleOccurrenceId],
      },
    });

    expect(isInstrumentationProvider(provider)).toBe(true);
    defineInstrumentation({
      events: {
        // @ts-expect-error Action hooks were replaced by tool.call hooks.
        "action.started": () => {},
      },
    });
  });

  it("exposes durable input request and resolution events", () => {
    const provider = defineInstrumentation({
      events: {
        "interaction.opened": (event) => void event.call?.callId,
        "interaction.settled": (event) => void event.outcome,
      },
    });

    expect(isInstrumentationProvider(provider)).toBe(true);
  });

  it("exposes channel delivery lifecycle events", () => {
    const provider = defineInstrumentation({
      events: {
        "delivery.consumed": (event) => void event.deliveryId,
        "delivery.settled": (event) => void event.outcome,
      },
    });

    expect(isInstrumentationProvider(provider)).toBe(true);
  });

  it("preserves the authored fields", () => {
    const setup = (): void => {};
    const declaration = defineInstrumentation({ setup });

    expect(declaration).toMatchObject({ setup });
  });
});

describe("isInstrumentationProvider", () => {
  it("rejects a value that never went through defineInstrumentation", () => {
    expect(isInstrumentationProvider({ events: {} })).toBe(false);
  });

  it.each([[null], [undefined], ["provider"], [42]])("rejects %p", (value) => {
    expect(isInstrumentationProvider(value)).toBe(false);
  });
});

import { isInstrumentationProvider } from "#instrumentation/provider.js";
import { isOtelDeclaration } from "#instrumentation/otel-value.js";

describe("otel from eve/instrumentation", () => {
  it("exports pure-data otel() without importing @vercel/otel", async () => {
    vi.resetModules();
    vi.doMock("@vercel/otel", () => {
      throw new Error("eve/instrumentation must not load @vercel/otel");
    });
    try {
      const mod = await import("#public/instrumentation/index.js");
      const tracePolicy = () => true;
      const declaration = mod.otel({ tracePolicy });
      expect(isOtelDeclaration(declaration)).toBe(true);
      expect(declaration.options.tracePolicy).toBe(tracePolicy);
    } finally {
      vi.doUnmock("@vercel/otel");
      vi.resetModules();
    }
  });
});
