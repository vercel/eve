import { describe, expect, it, vi } from "vitest";

type ExportPolicy = {
  span?: () => { redact?: boolean; inputs?: boolean; outputs?: boolean };
};

const captured = vi.hoisted(() => ({
  exportPolicy: undefined as ExportPolicy | undefined,
  lifecycleEvents: undefined as Record<string, unknown> | undefined,
}));

vi.mock("eve/instrumentation/otel", () => ({
  otelIntegration: (options: { exportPolicy?: ExportPolicy }) => {
    captured.exportPolicy = options.exportPolicy;
    return options;
  },
}));

vi.mock("eve/instrumentation", () => ({
  defineInstrumentation: (definition: { events?: Record<string, unknown> }) => {
    captured.lifecycleEvents = definition.events;
    return definition;
  },
}));

describe("Raindrop instrumentation templates", () => {
  it("registers an otel destination with redaction enabled by default and a turn lifecycle provider", async () => {
    await import("../../registry/instrumentation/raindrop");
    await import("../../registry/instrumentation/raindrop-lifecycle");

    expect(captured.exportPolicy?.span?.()).toEqual({
      redact: true,
      inputs: true,
      outputs: true,
    });
    expect(captured.lifecycleEvents).toMatchObject({
      "turn.started": expect.any(Function),
      "turn.settled": expect.any(Function),
    });
  });
});
