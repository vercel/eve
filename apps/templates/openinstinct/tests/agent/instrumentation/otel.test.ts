import otelInstrumentation from "@agent/instrumentation/otel";
import { describe, expect, it } from "vitest";

const baseContext = {
  agentName: "openinstinct",
  audience: "private" as const,
  channel: { kind: "channel:eve" as const },
  principalType: "user",
};

describe("openinstinct otel trace policy", () => {
  it("records inputs and outputs only in development", () => {
    const policy = otelInstrumentation.options.tracePolicy;
    expect(policy).toBeDefined();
    if (policy === undefined) {
      throw new Error("Expected openinstinct otel tracePolicy to be defined.");
    }

    expect(policy({ ...baseContext, environment: "development" })).toEqual({
      emit: true,
      recordInputs: true,
      recordOutputs: true,
    });
    expect(policy({ ...baseContext, environment: "preview" })).toEqual({
      emit: true,
      recordInputs: false,
      recordOutputs: false,
    });
    expect(policy({ ...baseContext, environment: "production" })).toEqual({
      emit: true,
      recordInputs: false,
      recordOutputs: false,
    });
  });
});
