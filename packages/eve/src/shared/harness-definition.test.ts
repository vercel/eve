import { describe, expect, it } from "vitest";

import {
  activeStagesOf,
  defineHarness,
  defineInternalHarness,
  HARNESS_STAGE,
  isModelCallError,
  resolveHarnessMount,
  type HarnessAction,
  type HarnessStage,
} from "#shared/harness-definition.js";

describe("defineHarness internal stage gate", () => {
  it("rejects internal length admission in public defineHarness()", () => {
    expect(() => defineHarness({ admitLengthCalls: () => true } as never)).toThrow(
      /A harness layer has no "admitLengthCalls" stage/,
    );
  });

  it("accepts public toolResult and steerWork stages in defineHarness()", () => {
    const layer = defineHarness({
      steerWork: async (_ctx, below) => await below(),
      toolResult: async (_ctx, below) => await below(),
    });
    expect(activeStagesOf(layer) & HARNESS_STAGE.toolResult).toBe(HARNESS_STAGE.toolResult);
    expect(activeStagesOf(layer) & HARNESS_STAGE.steerWork).toBe(HARNESS_STAGE.steerWork);
    expect(() =>
      defineHarness({
        steerWork: "background" as never,
      }),
    ).toThrow(/Harness layer "steerWork" must be of type function/);
    const publicStage: HarnessStage = "steerWork";
    expect(publicStage).toBe("steerWork");
  });

  it("registers scheduleToolCalls through defineHarness()", () => {
    const scheduling = defineHarness({
      scheduleToolCalls: () => [],
    });
    expect(activeStagesOf(scheduling) & HARNESS_STAGE.scheduleToolCalls).toBe(
      HARNESS_STAGE.scheduleToolCalls,
    );
    expect(activeStagesOf(scheduling) & HARNESS_STAGE.admitLengthCalls).toBe(0);
  });

  it("registers admitLengthCalls with or without scheduleToolCalls in defineInternalHarness()", () => {
    const admission = defineInternalHarness({
      admitLengthCalls: () => true,
    });
    expect(activeStagesOf(admission) & HARNESS_STAGE.admitLengthCalls).toBe(
      HARNESS_STAGE.admitLengthCalls,
    );
    expect(activeStagesOf(admission) & HARNESS_STAGE.scheduleToolCalls).toBe(0);

    const combined = defineInternalHarness({
      admitLengthCalls: (_ctx, calls) => calls.map((call) => call.toolCallId),
      scheduleToolCalls: (_ctx, calls) => calls.map(() => ({ eager: false, lock: "file:/a.ts" })),
    });
    expect(activeStagesOf(combined) & HARNESS_STAGE.scheduleToolCalls).toBe(
      HARNESS_STAGE.scheduleToolCalls,
    );
    expect(activeStagesOf(combined) & HARNESS_STAGE.admitLengthCalls).toBe(
      HARNESS_STAGE.admitLengthCalls,
    );
  });

  it("rejects non-function values for scheduling and admission stages", () => {
    expect(() =>
      defineHarness({
        scheduleToolCalls: "bad" as never,
      }),
    ).toThrow(/Harness layer "scheduleToolCalls" must be of type function/);

    expect(() =>
      defineInternalHarness({
        admitLengthCalls: true as never,
      }),
    ).toThrow(/Harness layer "admitLengthCalls" must be of type function/);
  });

  it("unpacks HarnessMount forms and validates known ModelErrorReason kinds", () => {
    const custom = defineHarness({ instructions: "Custom." });
    expect(resolveHarnessMount(undefined)).toEqual({
      harness: undefined,
      replaceDefaults: false,
    });
    expect(resolveHarnessMount(false)).toEqual({
      harness: undefined,
      replaceDefaults: true,
    });
    expect(resolveHarnessMount(custom)).toEqual({
      harness: custom,
      replaceDefaults: false,
    });
    expect(resolveHarnessMount({ replace: custom })).toEqual({
      harness: custom,
      replaceDefaults: true,
    });
    expect(() => resolveHarnessMount({ replace: {} } as never)).toThrow(/harness mount/i);

    expect(
      isModelCallError({
        kind: "eve.model_error",
        reason: { kind: "rate_limit" },
        retryable: true,
      }),
    ).toBe(true);
    expect(
      isModelCallError({
        kind: "eve.model_error",
        reason: { kind: "bogus_reason" },
        retryable: true,
      }),
    ).toBe(false);

    const validAction: HarnessAction = { settle: "done" };
    expect(validAction.settle).toBe("done");
    // @ts-expect-error HarnessAction branches are mutually exclusive.
    const invalidAction: HarnessAction = { fail: "y", settle: "x" };
    expect(invalidAction).toBeDefined();
    // @ts-expect-error Internal stages are excluded from public HarnessStage.
    const internalStage: HarnessStage = "admitLengthCalls";
    expect(internalStage).toBe("admitLengthCalls");
  });
});
