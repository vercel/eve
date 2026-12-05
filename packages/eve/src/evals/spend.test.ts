import { describe, expect, it, vi } from "vitest";

import {
  EvalSpendCapExceededError,
  EvalSpendMeter,
  RunSpendLedger,
  summarizeSpend,
} from "#evals/spend.js";

describe("RunSpendLedger", () => {
  it("calls onCapReached once when the total first reaches the cap", () => {
    const onCapReached = vi.fn();
    const ledger = new RunSpendLedger({ maxSpendUsd: 1, onCapReached });

    ledger.adjust(0.5);
    expect(ledger.capReached).toBe(false);
    ledger.adjust(0.5);
    ledger.adjust(1);

    expect(ledger.capReached).toBe(true);
    expect(onCapReached).toHaveBeenCalledTimes(1);
    expect(onCapReached.mock.calls[0]?.[0]).toBeInstanceOf(EvalSpendCapExceededError);
  });

  it("never trips without a cap", () => {
    const onCapReached = vi.fn();
    new RunSpendLedger({ maxSpendUsd: undefined, onCapReached }).adjust(1_000_000);
    expect(onCapReached).not.toHaveBeenCalled();
  });
});

describe("EvalSpendMeter", () => {
  it("is undefined until a source reports a cost", () => {
    expect(new EvalSpendMeter().spendUsd).toBeUndefined();
  });

  it("adds direct, judge and session spend into one total and the run ledger", () => {
    const onCapReached = vi.fn();
    const ledger = new RunSpendLedger({ maxSpendUsd: 100, onCapReached });
    const meter = new EvalSpendMeter(ledger);

    meter.recordDirect(0.1);
    meter.recordJudge(0.2);
    meter.observeSessionUsage("s1:0", 0.3);

    expect(meter.spendUsd).toBeCloseTo(0.6);
  });

  it("counts a repeated session usage event once", () => {
    const meter = new EvalSpendMeter();
    meter.observeSessionUsage("s1:0", 0.3);
    meter.observeSessionUsage("s1:0", 0.3);
    expect(meter.spendUsd).toBeCloseTo(0.3);
  });

  it("replaces the live session estimate with the settled figure without double counting", () => {
    const adjustments: number[] = [];
    const ledger = new RunSpendLedger({ maxSpendUsd: undefined, onCapReached: vi.fn() });
    vi.spyOn(ledger, "adjust").mockImplementation((delta) => void adjustments.push(delta));
    const meter = new EvalSpendMeter(ledger);

    meter.observeSessionUsage("s1:0", 0.3);
    meter.settleSessions(0.25);

    expect(meter.spendUsd).toBeCloseTo(0.25);
    expect(adjustments[0]).toBeCloseTo(0.3);
    expect(adjustments[1]).toBeCloseTo(-0.05);
  });

  it("keeps the live session estimate when no final figure exists", () => {
    const meter = new EvalSpendMeter();
    meter.observeSessionUsage("s1:0", 0.3);
    meter.settleSessions(undefined);
    expect(meter.spendUsd).toBeCloseTo(0.3);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects recordSpend(%s)", (usd) => {
    expect(() => new EvalSpendMeter().recordDirect(usd)).toThrow(/non-negative finite/);
  });

  it("trips the run cap from any source", () => {
    const onCapReached = vi.fn();
    const meter = new EvalSpendMeter(new RunSpendLedger({ maxSpendUsd: 1, onCapReached }));
    meter.recordJudge(1.5);
    expect(onCapReached).toHaveBeenCalledTimes(1);
  });
});

describe("summarizeSpend", () => {
  it("totals spend and counts evals with no reported cost", () => {
    expect(
      summarizeSpend({
        results: [{ spendUsd: 1 }, { spendUsd: 0.5 }, {}],
        maxSpendUsd: 5,
        capExceeded: false,
        skippedDueToCap: 0,
      }),
    ).toEqual({
      totalUsd: 1.5,
      maxSpendUsd: 5,
      capExceeded: false,
      skippedDueToCap: 0,
      unpricedEvals: 1,
    });
  });
});
