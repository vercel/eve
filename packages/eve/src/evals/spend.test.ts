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
    meter.sessionUsage("s1", "0", 0.3);

    expect(meter.spendUsd).toBeCloseTo(0.6);
  });

  it("counts a repeated session usage event once", () => {
    const meter = new EvalSpendMeter();
    meter.sessionUsage("s1", "0", 0.3);
    meter.sessionUsage("s1", "0", 0.3);
    expect(meter.spendUsd).toBeCloseTo(0.3);
  });

  it("replaces the live session estimate with the settled figure without double counting", () => {
    const adjustments: number[] = [];
    const ledger = new RunSpendLedger({ maxSpendUsd: undefined, onCapReached: vi.fn() });
    vi.spyOn(ledger, "adjust").mockImplementation((delta) => void adjustments.push(delta));
    const meter = new EvalSpendMeter(ledger);

    meter.sessionUsage("s1", "0", 0.3);
    meter.settleSessions(0.25);

    expect(meter.spendUsd).toBeCloseTo(0.25);
    expect(adjustments[0]).toBeCloseTo(0.3);
    expect(adjustments[1]).toBeCloseTo(-0.05);
  });

  it("keeps the live session estimate when no final figure exists", () => {
    const meter = new EvalSpendMeter();
    meter.sessionUsage("s1", "0", 0.3);
    meter.settleSessions(undefined);
    expect(meter.spendUsd).toBeCloseTo(0.3);
  });

  it("ignores usage from a child session the eval saw open, whichever arrives first", () => {
    const adjustments: number[] = [];
    const ledger = new RunSpendLedger({ maxSpendUsd: undefined, onCapReached: vi.fn() });
    vi.spyOn(ledger, "adjust").mockImplementation((delta) => void adjustments.push(delta));
    const meter = new EvalSpendMeter(ledger);

    meter.sessionUsage("parent", "0", 0.4);
    meter.sessionUsage("child-a", "0", 0.4);
    meter.childOpened("child-a");
    meter.childOpened("child-b");
    meter.sessionUsage("child-b", "0", 0.2);

    expect(meter.spendUsd).toBeCloseTo(0.4);
    expect(adjustments.reduce((total, delta) => total + delta, 0)).toBeCloseTo(0.4);
  });

  it("does not trip the cap on a child session's usage that the parent already counts", () => {
    const onCapReached = vi.fn();
    const meter = new EvalSpendMeter(new RunSpendLedger({ maxSpendUsd: 1, onCapReached }));

    meter.sessionUsage("parent", "0", 0.6);
    meter.childOpened("child");
    meter.sessionUsage("child", "0", 0.6);

    expect(onCapReached).not.toHaveBeenCalled();
    expect(meter.spendUsd).toBeCloseTo(0.6);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects recordSpend(%s)", (usd) => {
    expect(() => new EvalSpendMeter().recordDirect(usd)).toThrow(/non-negative finite/);
  });

  it("ignores negative and non-finite costs so they cannot offset real spend", () => {
    const onCapReached = vi.fn();
    const meter = new EvalSpendMeter(new RunSpendLedger({ maxSpendUsd: 1, onCapReached }));

    meter.recordJudge(0.6);
    meter.sessionUsage("s", "a", -100);
    meter.sessionUsage("s", "b", Number.NaN);
    meter.recordJudge(-100);
    meter.settleSessions(-100);
    expect(onCapReached).not.toHaveBeenCalled();
    meter.sessionUsage("s", "c", 0.5);

    expect(onCapReached).toHaveBeenCalledTimes(1);
    expect(meter.spendUsd).toBeCloseTo(1.1);
  });

  it("keeps the settled total when late usage or a child open arrives after settling", () => {
    const onCapReached = vi.fn();
    const meter = new EvalSpendMeter(new RunSpendLedger({ maxSpendUsd: 1, onCapReached }));

    meter.sessionUsage("s", "a", 0.4);
    meter.settleSessions(0.4);
    meter.sessionUsage("s", "b", 0.5);
    meter.childOpened("s");
    meter.sessionUsage("s", "c", 0.5);

    expect(meter.spendUsd).toBeCloseTo(0.4);
    expect(onCapReached).not.toHaveBeenCalled();
  });

  it("keeps live session spend when the run aborts before a final total", () => {
    const meter = new EvalSpendMeter(
      new RunSpendLedger({ maxSpendUsd: 1, onCapReached: vi.fn() }),
    );

    meter.sessionUsage("s", "turn-1", 0.6);
    meter.sessionUsage("s", "turn-2", 0.5);

    expect(meter.spendUsd).toBeCloseTo(1.1);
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
