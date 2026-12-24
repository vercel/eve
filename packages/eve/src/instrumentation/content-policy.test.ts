import { instrumentationScope } from "#instrumentation/scope.js";
import { describe, expect, it } from "vitest";

import { instrumentationEventForTraceDecision } from "#instrumentation/content-policy.js";
import type { InstrumentationEvent } from "#instrumentation/lifecycle.js";

const event: InstrumentationEvent = {
  idempotencyKey: "model:session-1:turn-1:0:0:0",
  input: { instructions: "private prompt", messages: [] },
  model: { modelId: "test", provider: "test" },
  scope: instrumentationScope(
    {
      runId: "session-1:turn-1:0:0",
      attempt: 0,
      sessionId: "session-1",
      turnId: "turn-1",
    },
    0,
  ),
  type: "model.call.started",
};

const contentContext = (
  audience: "public" | "private" | "unknown",
  environment: "development" | "preview" | "production" = "production",
) => ({ audience, environment });

describe("instrumentationEventForTraceDecision", () => {
  it("applies directional OTel content decisions", () => {
    expect(
      instrumentationEventForTraceDecision(
        event,
        { action: "record", recordInputs: false, recordOutputs: true },
        contentContext("public"),
      ),
    ).toMatchObject({ input: undefined });
  });

  it("classifies approval requests as outputs and responses as inputs", () => {
    const decision = { action: "record", recordInputs: false, recordOutputs: true } as const;
    expect(
      instrumentationEventForTraceDecision(
        {
          call: { callId: "call-1", name: "weather" },
          idempotencyKey: "input-1",
          kind: "approval",
          request: { prompt: "Approve weather?" },
          interactionId: "request-1",
          scope: event.scope,
          type: "interaction.opened",
        },
        decision,
        contentContext("public"),
      ),
    ).toMatchObject({ request: { prompt: "Approve weather?" } });
    expect(
      instrumentationEventForTraceDecision(
        {
          idempotencyKey: "input-1",
          kind: "approval",
          outcome: "accepted",
          interactionId: "request-1",
          answer: { optionId: "approve" },
          scope: event.scope,
          type: "interaction.settled",
        },
        decision,
        contentContext("public"),
      ),
    ).toMatchObject({ answer: undefined });
  });

  it("applies the OTel audience ceiling", () => {
    expect(
      instrumentationEventForTraceDecision(
        event,
        { action: "record", recordInputs: true, recordOutputs: true },
        contentContext("private"),
      ),
    ).toMatchObject({ input: undefined });
  });

  it("uses an already-intersected forwarded decision without reapplying origin audience", () => {
    expect(
      instrumentationEventForTraceDecision(
        event,
        { action: "record", recordInputs: true, recordOutputs: false },
        contentContext("private"),
        { applyAudienceCeiling: false },
      ),
    ).toMatchObject({ input: { instructions: "private prompt" } });
  });

  it("removes content from dropped OTel traces", () => {
    expect(
      instrumentationEventForTraceDecision(event, { action: "drop" }, contentContext("public")),
    ).toMatchObject({ input: undefined });
  });

  it("preserves only allowlisted error class names via errorType while keeping errorCode stable when recordOutputs is false", () => {
    const safeError = new Error("secret response body");
    safeError.name = "AI_APICallError";
    const unsafeError = new Error("secret response body");
    unsafeError.name = "sk-secret-value";
    for (const type of ["model.retried", "model.settled"] as const) {
      const allowed = instrumentationEventForTraceDecision(
        { error: safeError, errorCode: "MODEL_CALL_FAILED", outcome: "failed", type } as never,
        { action: "record", recordInputs: false, recordOutputs: false },
        contentContext("public"),
      ) as { error?: Error; errorCode?: string; errorType?: string };
      expect(allowed.error).toBeUndefined();
      expect(allowed.errorCode).toBe("MODEL_CALL_FAILED");
      expect(allowed.errorType).toBe("AI_APICallError");

      const blocked = instrumentationEventForTraceDecision(
        { error: unsafeError, errorCode: "MODEL_CALL_FAILED", outcome: "failed", type } as never,
        { action: "record", recordInputs: false, recordOutputs: false },
        contentContext("public"),
      ) as { error?: Error; errorCode?: string; errorType?: string };
      expect(blocked.error).toBeUndefined();
      expect(blocked.errorCode).toBe("MODEL_CALL_FAILED");
      expect(blocked.errorType).toBeUndefined();
    }
  });
});
