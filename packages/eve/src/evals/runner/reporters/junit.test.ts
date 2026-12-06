import { beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyDerivedFacts } from "#evals/runner/derive-run-facts.js";
import { junitReporter } from "#evals/reporters/index.js";
import type { EveEvalResult, EveEvalRunSummary, EveEvalTarget } from "#evals/types.js";

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("node:fs/promises", () => fsMocks);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("junitReporter", () => {
  it("writes one testsuite with passed and failed evals as JUnit XML", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml", suiteName: "suite & one" });

    await reporter.onRunComplete(makeSummary());

    expect(fsMocks.mkdir).toHaveBeenCalledWith("/tmp/eve", { recursive: true });
    expect(fsMocks.writeFile).toHaveBeenCalledOnce();
    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('<testsuite name="suite &amp; one" tests="2" failures="1" skipped="0"');
    expect(xml).toContain('<testcase classname="eve.eval" name="runtime/passes"');
    expect(xml).toContain('<failure message="contains (0% &lt; 100%): expected hello">');
    expect(xml).not.toContain("Successful assertion details");
  });

  it("defaults the suite name", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml" });

    await reporter.onRunComplete(makeSummary());

    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('<testsuite name="eve evals" tests="2" failures="1" skipped="0"');
  });

  it("adds a failing test case when the suite gate fails", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml" });
    const summary = makeSummary();

    await reporter.onRunComplete({
      ...summary,
      gate: { passed: false, reason: "pass rate <80%" },
    });

    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('tests="3" failures="2" skipped="0"');
    expect(xml).toContain('<testcase classname="eve.suite" name="eve.gate" time="0.000">');
    expect(xml).toContain('<failure message="pass rate &lt;80%">');
  });

  it("adds a failing test case when the spend cap stopped the run", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml" });
    const summary = makeSummary();

    await reporter.onRunComplete({
      ...summary,
      spend: {
        totalUsd: 2,
        maxSpendUsd: 2,
        capExceeded: true,
        skippedDueToCap: 4,
        unpricedEvals: 0,
      },
    });

    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('tests="3" failures="2" skipped="0"');
    expect(xml).toContain('name="eve.spend-cap"');
    expect(xml).toContain("spend cap reached at $2 of $2; 4 evals skipped");
  });

  it("adds no suite failure when the gate passes and the cap held", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml" });
    const summary = makeSummary();

    await reporter.onRunComplete({
      ...summary,
      gate: { passed: true },
      spend: { totalUsd: 1, capExceeded: false, skippedDueToCap: 0, unpricedEvals: 0 },
    });

    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('tests="2" failures="1" skipped="0"');
    expect(xml).not.toContain("eve.suite");
  });

  it("renders skipped evals as skipped test cases", async () => {
    const reporter = junitReporter({ filePath: "/tmp/eve/junit.xml" });
    const summary = makeSummary();
    await reporter.onRunComplete({
      ...summary,
      failed: 0,
      passed: 0,
      results: [
        makeEvalResult({
          id: "runtime/skips",
          skipReason: "dev routes unavailable",
          verdict: "skipped",
        }),
      ],
      skipped: 1,
    });

    const [, xml] = fsMocks.writeFile.mock.calls[0]!;
    expect(xml).toContain('tests="1" failures="0" skipped="1"');
    expect(xml).toContain('<skipped message="dev routes unavailable"/>');
  });
});

function makeSummary(): EveEvalRunSummary {
  return {
    results: [
      makeEvalResult({ id: "runtime/passes", verdict: "passed" }),
      makeEvalResult({
        id: "runtime/fails",
        assertions: [
          {
            name: "contains",
            score: 0,
            severity: "gate",
            threshold: 1,
            passed: false,
            errored: false,
            message: "expected hello",
          },
        ],
        verdict: "failed",
      }),
    ],
    completedAt: "2026-01-01T00:00:02.000Z",
    errored: 0,
    failed: 1,
    passed: 1,
    scored: 0,
    skipped: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    target: makeTarget(),
  };
}

function makeEvalResult(overrides: Partial<EveEvalResult> = {}): EveEvalResult {
  return {
    id: "eval-1",
    assertions: [
      {
        message: "Successful assertion details",
        metadata: { rationale: "Successful rationale details" },
        name: "check",
        score: 1,
        severity: "gate",
        passed: true,
        errored: false,
      },
    ],
    result: {
      sessionEnded: false,
      derived: createEmptyDerivedFacts(),
      events: [],
      reply: "done",
      data: "done",
      status: "completed",
      traceContexts: [],
    },
    verdict: "passed",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function makeTarget(): EveEvalTarget {
  return {
    capabilities: { devRoutes: true },
    kind: "local",
    url: "http://127.0.0.1:3000",
  };
}
