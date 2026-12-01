import { describe, expect, it } from "vitest";

import { computeEvalVerdict } from "#evals/runner/execute-eval.js";
import type { AssertionResult } from "#evals/types.js";

function assertion(overrides: Partial<AssertionResult>): AssertionResult {
  return {
    name: "a",
    score: 1,
    severity: "gate",
    passed: true,
    errored: false,
    ...overrides,
  };
}

describe("computeEvalVerdict", () => {
  it("passes when every assertion passed", () => {
    expect(
      computeEvalVerdict({
        assertions: [assertion({ severity: "gate" }), assertion({ severity: "soft", score: 0.9 })],
      }),
    ).toBe("passed");
  });

  it("fails on any execution error", () => {
    expect(computeEvalVerdict({ error: "boom", assertions: [] })).toBe("failed");
  });

  it("fails when a gate assertion failed", () => {
    expect(
      computeEvalVerdict({
        assertions: [assertion({ severity: "gate", score: 0, passed: false, errored: false })],
      }),
    ).toBe("failed");
  });

  it("scores (soft fail) when only a soft assertion fell below threshold", () => {
    expect(
      computeEvalVerdict({
        assertions: [
          assertion({ severity: "gate", passed: true, errored: false }),
          assertion({
            severity: "soft",
            threshold: 0.6,
            score: 0.3,
            passed: false,
            errored: false,
          }),
        ],
      }),
    ).toBe("scored");
  });

  it("prefers failed over scored when both a gate and a soft assertion failed", () => {
    expect(
      computeEvalVerdict({
        assertions: [
          assertion({
            severity: "soft",
            threshold: 0.6,
            score: 0.3,
            passed: false,
            errored: false,
          }),
          assertion({ severity: "gate", score: 0, passed: false, errored: false }),
        ],
      }),
    ).toBe("failed");
  });

  it("passes when a tracked soft assertion has no verdict", () => {
    expect(
      computeEvalVerdict({
        assertions: [assertion({ severity: "soft", score: 0.1, passed: undefined })],
      }),
    ).toBe("passed");
  });

  it("fails when a scorer errored without producing a score", () => {
    expect(
      computeEvalVerdict({
        assertions: [
          assertion({ severity: "gate", score: undefined, passed: false, errored: true }),
        ],
      }),
    ).toBe("failed");
  });

  it("returns skipped when an eval intentionally skips without another failure", () => {
    expect(
      computeEvalVerdict({
        assertions: [],
        skipReason: "unsupported target",
      }),
    ).toBe("skipped");
  });

  it("never lets an explicit skip mask errors or failed gates", () => {
    expect(
      computeEvalVerdict({
        assertions: [assertion({ severity: "gate", score: 0, passed: false, errored: false })],
        error: "ignored",
        skipReason: "unsupported target",
      }),
    ).toBe("failed");
  });
});
