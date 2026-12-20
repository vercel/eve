import { describe, expect, it } from "vitest";

import { defineHarness, defineInternalHarness, HARNESS_STAGE } from "#shared/harness-definition.js";

describe("defineHarness internal stage gate", () => {
  it.each(["projectToolOutput", "scheduleToolCalls", "admitLengthCalls"] as const)(
    "rejects internal stage %s in public defineHarness()",
    (stage) => {
      const layer = { [stage]: () => undefined };
      expect(() => defineHarness(layer as never)).toThrow(
        new RegExp(`A harness layer has no "${stage}" stage`),
      );
    },
  );

  it("accepts scheduleToolCalls and admitLengthCalls in defineInternalHarness() and sets stage bitmasks", () => {
    const scheduling = defineInternalHarness({
      scheduleToolCalls: () => [],
    });
    expect(scheduling.activeStages & HARNESS_STAGE.scheduleToolCalls).toBe(
      HARNESS_STAGE.scheduleToolCalls,
    );
    expect(scheduling.activeStages & HARNESS_STAGE.admitLengthCalls).toBe(0);

    const admission = defineInternalHarness({
      admitLengthCalls: () => true,
    });
    expect(admission.activeStages & HARNESS_STAGE.admitLengthCalls).toBe(
      HARNESS_STAGE.admitLengthCalls,
    );
    expect(admission.activeStages & HARNESS_STAGE.scheduleToolCalls).toBe(0);

    const combined = defineInternalHarness({
      admitLengthCalls: (_ctx, calls) => calls.map((call) => call.toolCallId),
      scheduleToolCalls: (_ctx, calls) => calls.map(() => ({ eager: false, lock: "file:/a.ts" })),
    });
    expect(combined.activeStages & HARNESS_STAGE.scheduleToolCalls).toBe(
      HARNESS_STAGE.scheduleToolCalls,
    );
    expect(combined.activeStages & HARNESS_STAGE.admitLengthCalls).toBe(
      HARNESS_STAGE.admitLengthCalls,
    );
  });

  it("rejects non-function values for internal scheduling and admission stages", () => {
    expect(() =>
      defineInternalHarness({
        scheduleToolCalls: "bad" as never,
      }),
    ).toThrow(/Harness layer "scheduleToolCalls" must be of type function/);

    expect(() =>
      defineInternalHarness({
        admitLengthCalls: true as never,
      }),
    ).toThrow(/Harness layer "admitLengthCalls" must be of type function/);
  });
});
