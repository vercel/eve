import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resolveEffectiveTraceContent,
  resolveTracePolicy,
  resolveTracePolicyDecision,
  shouldSuppressGatewayTranscripts,
} from "#shared/trace-policy.js";

const contentContext = (
  audience: "public" | "private" | "unknown",
  environment: "development" | "preview" | "production" = "production",
) => ({ audience, environment });

const traceContext = (
  audience: "public" | "private" | "unknown",
  environment: "development" | "preview" | "production" = "production",
) => ({
  agentName: "weather",
  ...contentContext(audience, environment),
  channel: { kind: "http" as const },
  principalType: "anonymous",
});

describe("resolveTracePolicyDecision", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [{ emit: false }, { action: "drop" }],
    [
      { emit: true, recordInputs: false, recordOutputs: false },
      { action: "record", recordInputs: false, recordOutputs: false },
    ],
    [
      { emit: true, recordInputs: true, recordOutputs: false },
      {
        action: "record",
        recordInputs: true,
        recordOutputs: false,
        explicitContentAudience: "private",
      },
    ],
    [
      { emit: true, recordInputs: false, recordOutputs: true },
      {
        action: "record",
        recordInputs: false,
        recordOutputs: true,
        explicitContentAudience: "private",
      },
    ],
    [
      { emit: true, recordInputs: true, recordOutputs: true },
      {
        action: "record",
        recordInputs: true,
        recordOutputs: true,
        explicitContentAudience: "private",
      },
    ],
  ] as const)("normalizes the explicit $decision.emit decision", (decision, expected) => {
    expect(resolveTracePolicyDecision(decision, contentContext("private"))).toEqual(expected);
  });

  it("maps false to the legacy drop behavior", () => {
    expect(resolveTracePolicyDecision(false, contentContext("public"))).toEqual({
      action: "drop",
    });
  });

  it.each([
    ["public", "production", true],
    ["private", "production", false],
    ["unknown", "production", false],
    ["unknown", "development", true],
    ["unknown", "preview", false],
  ] as const)("maps true through the %s %s content ceiling", (audience, environment, content) => {
    expect(resolveTracePolicyDecision(true, contentContext(audience, environment))).toEqual({
      action: "record",
      recordInputs: content,
      recordOutputs: content,
    });
  });

  it("preserves unknown development content for a legacy true decision", () => {
    expect(resolveTracePolicyDecision(true, contentContext("unknown", "development"))).toEqual({
      action: "record",
      recordInputs: true,
      recordOutputs: true,
    });
  });

  it("fails closed when the policy throws", () => {
    expect(
      resolveTracePolicy(() => {
        throw new Error("boom");
      }, traceContext("public")),
    ).toEqual({ action: "drop" });
  });

  it("fails closed when policy error reporting also throws", () => {
    expect(
      resolveTracePolicy(
        () => {
          throw new Error("policy failed");
        },
        traceContext("public"),
        () => {
          throw new Error("reporting failed");
        },
      ),
    ).toEqual({ action: "drop" });
  });

  it.each([
    ["public", "production", true],
    ["private", "production", false],
    ["unknown", "production", false],
    ["unknown", "development", true],
    ["unknown", "preview", false],
  ] as const)(
    "emits the default %s %s trace with the expected content",
    (audience, environment, content) => {
      expect(resolveTracePolicy(undefined, traceContext(audience, environment))).toEqual({
        action: "record",
        recordInputs: content,
        recordOutputs: content,
      });
    },
  );
});

describe("shouldSuppressGatewayTranscripts", () => {
  it.each([
    [{ action: "drop" as const }, true],
    [{ action: "record" as const, recordInputs: false, recordOutputs: false }, true],
    [{ action: "record" as const, recordInputs: true, recordOutputs: false }, true],
    [{ action: "record" as const, recordInputs: false, recordOutputs: true }, true],
    [{ action: "record" as const, recordInputs: true, recordOutputs: true }, false],
    [{ recordInputs: false, recordOutputs: false }, true],
    [{ recordInputs: true, recordOutputs: false }, true],
    [{ recordInputs: false, recordOutputs: true }, true],
    [{ recordInputs: true, recordOutputs: true }, false],
  ])("derives suppression %s -> %s", (decision, expected) => {
    expect(shouldSuppressGatewayTranscripts(decision)).toBe(expected);
  });
});

describe("resolveEffectiveTraceContent", () => {
  it("intersects persisted decisions with a forwarded trace policy ceiling", () => {
    const effective = resolveEffectiveTraceContent({
      trace: traceContext("public"),
      persistedSessionDecision: { action: "record", recordInputs: true, recordOutputs: true },
      forwardedTracePolicy: {
        ceiling: { recordInputs: true, recordOutputs: false },
        originAudience: "public",
      },
    });
    expect(effective).toMatchObject({
      emit: true,
      recordInputs: true,
      recordOutputs: false,
      capturesPrincipalIds: false,
      suppressGatewayTranscripts: true,
    });
  });

  it("drops when requireSampledParent is set and the parent trace is unsampled", () => {
    const effective = resolveEffectiveTraceContent({
      trace: traceContext("public"),
      parentTraceContext: { traceFlags: 0 },
      policy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
      requireSampledParent: true,
    });
    expect(effective).toMatchObject({
      decision: { action: "drop" },
      emit: false,
      recordInputs: false,
      recordOutputs: false,
      suppressGatewayTranscripts: true,
    });
  });

  it("keeps provider-mode resolution independent from inherited scope decisions", () => {
    const effective = resolveEffectiveTraceContent({
      trace: traceContext("public"),
      traceSeed: { decision: { action: "drop" }, traceFlags: 0 },
      policy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
      inheritScopeDecision: false,
      applyCallerCapture: false,
      applyLiveAudienceCeiling: false,
    });
    expect(effective).toMatchObject({
      emit: true,
      recordInputs: true,
      recordOutputs: true,
      capturesPrincipalIds: true,
      suppressGatewayTranscripts: false,
    });
  });

  it("fails closed and invokes onPolicyError when a trace policy throws", () => {
    const onPolicyError = vi.fn();
    const effective = resolveEffectiveTraceContent(
      {
        trace: traceContext("public"),
        policy: () => {
          throw new Error("boom");
        },
        inheritScopeDecision: false,
      },
      { onPolicyError },
    );
    expect(onPolicyError).toHaveBeenCalledOnce();
    expect(effective.emit).toBe(false);
    expect(effective.decision).toEqual({ action: "drop" });
  });

  it("applies caller capture flags and live audience ceilings", () => {
    const effective = resolveEffectiveTraceContent({
      trace: traceContext("public"),
      audience: "private",
      policy: () => true,
      callerCapture: { emit: true, recordInputs: true, recordOutputs: false },
    });
    expect(effective).toMatchObject({
      emit: true,
      recordInputs: false,
      recordOutputs: false,
      capturesPrincipalIds: false,
      suppressGatewayTranscripts: true,
    });
  });
});
