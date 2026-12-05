import { beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyDerivedFacts } from "#evals/runner/derive-run-facts.js";
import { writeArtifacts } from "#evals/runner/artifacts.js";
import type { EveEvalResult, EveEvalRunSummary } from "#evals/types.js";

const fsMocks = vi.hoisted(() => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("node:fs/promises", () => fsMocks);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("eval artifacts", () => {
  it("persists trace contexts in summary, index, and detail artifacts", async () => {
    await writeArtifacts("/tmp/eve-evals", judgedSummary());

    const expected = [
      {
        primary: true,
        sessionId: "session-1",
        spanId: "0123456789abcdef",
        traceFlags: 1,
        traceId: "0123456789abcdef0123456789abcdef",
      },
    ];
    expect(writtenJson("/tmp/eve-evals/summary.json")).toMatchObject({
      evals: [{ traceContexts: expected }],
    });
    expect(writtenJson("/tmp/eve-evals/results.jsonl")).toMatchObject({
      traceContexts: expected,
    });
    expect(writtenJson("/tmp/eve-evals/evals/quality/source.json")).toMatchObject({
      result: { traceContexts: expected },
    });
  });

  it("persists the suite gate and spend in summary.json", async () => {
    const summary: EveEvalRunSummary = {
      ...skippedSummary(),
      target: { capabilities: { devRoutes: false }, kind: "none", url: "" },
      gate: { passed: false, reason: "too low", metrics: { passRate: 0.5 } },
      spend: {
        totalUsd: 0.25,
        maxSpendUsd: 1,
        capExceeded: false,
        skippedDueToCap: 0,
        unpricedEvals: 2,
      },
    };

    await writeArtifacts("/tmp/eve-evals", summary);

    expect(writtenJson("/tmp/eve-evals/summary.json")).toMatchObject({
      target: { kind: "none", url: "" },
      gate: { passed: false, reason: "too low", metrics: { passRate: 0.5 } },
      spend: { totalUsd: 0.25, maxSpendUsd: 1, capExceeded: false, unpricedEvals: 2 },
    });
  });

  it("persists skipped counts and reasons in every JSON artifact", async () => {
    await writeArtifacts("/tmp/eve-evals", skippedSummary());

    const summary = writtenJson("/tmp/eve-evals/summary.json");
    expect(summary).toMatchObject({
      skipped: 1,
      evals: [{ id: "runtime/skipped", skipReason: "dev routes unavailable" }],
    });

    const result = writtenJson("/tmp/eve-evals/results.jsonl");
    expect(result).toMatchObject({
      id: "runtime/skipped",
      skipReason: "dev routes unavailable",
    });

    const detail = writtenJson("/tmp/eve-evals/evals/runtime/skipped.json");
    expect(detail).toMatchObject({
      id: "runtime/skipped",
      skipReason: "dev routes unavailable",
    });
  });

  it("persists each eval's spend in the results line and the detail artifact", async () => {
    const base = skippedSummary();
    const [result] = base.results;
    if (result === undefined) throw new Error("expected a result");
    await writeArtifacts("/tmp/eve-evals", { ...base, results: [{ ...result, spendUsd: 0.25 }] });

    expect(writtenJson("/tmp/eve-evals/results.jsonl")).toMatchObject({ spendUsd: 0.25 });
    expect(writtenJson("/tmp/eve-evals/evals/runtime/skipped.json")).toMatchObject({
      spendUsd: 0.25,
    });
  });

  it("writes each repeated attempt to its own detail and event files", async () => {
    const base = skippedSummary();
    const [result] = base.results;
    if (result === undefined) throw new Error("expected a result");
    await writeArtifacts("/tmp/eve-evals", {
      ...base,
      results: [1, 2].map((attempt) => ({ ...result, attempt })),
    });

    expect(writtenJson("/tmp/eve-evals/summary.json")).toMatchObject({
      evals: [{ attempt: 1 }, { attempt: 2 }],
    });
    for (const attempt of [1, 2]) {
      expect(
        writtenJson(`/tmp/eve-evals/evals/runtime/skipped.attempt-${attempt}.json`),
      ).toMatchObject({ id: "runtime/skipped", attempt });
      expect(fsMocks.writeFile).toHaveBeenCalledWith(
        `/tmp/eve-evals/evals/runtime/skipped.attempt-${attempt}.events.ndjson`,
        "\n",
      );
    }
  });

  it("records each eval's start and completion time in every JSON artifact", async () => {
    await writeArtifacts("/tmp/eve-evals", skippedSummary());

    const timing = {
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
    };
    expect(writtenJson("/tmp/eve-evals/summary.json")).toMatchObject({ evals: [timing] });
    expect(writtenJson("/tmp/eve-evals/results.jsonl")).toMatchObject(timing);
    expect(writtenJson("/tmp/eve-evals/evals/runtime/skipped.json")).toMatchObject(timing);
  });

  it("keeps assertion diagnostics in the run summary", async () => {
    await writeArtifacts("/tmp/eve-evals", judgedSummary());

    const summary = writtenJson("/tmp/eve-evals/summary.json");
    expect(summary).toMatchObject({
      evals: [
        {
          assertions: [
            {
              message: 'state: {"input":"Name the source.","output":"No source."}',
              metadata: {
                question: { type: "boolean", instructions: "cites a source" },
                state: { input: "Name the source.", output: "No source." },
                answer: { type: "boolean", probability: 0 },
                usageScope: "assertion",
              },
              name: "judge.boolean",
              passed: false,
              errored: false,
              score: 0,
              severity: "soft",
              threshold: 0.8,
            },
          ],
          id: "quality/source",
          verdict: "scored",
        },
      ],
    });
  });
});

function writtenJson(path: string): Record<string, unknown> {
  const call = fsMocks.writeFile.mock.calls.find(([writtenPath]) => writtenPath === path);
  expect(call, `expected ${path} to be written`).toBeDefined();
  return JSON.parse(call?.[1] as string) as Record<string, unknown>;
}

function skippedSummary(): EveEvalRunSummary {
  const result: EveEvalResult = {
    id: "runtime/skipped",
    assertions: [],
    result: {
      sessionEnded: false,
      derived: createEmptyDerivedFacts(),
      events: [],
      reply: undefined,
      data: null,
      status: "completed",
      traceContexts: [],
    },
    verdict: "skipped",
    skipReason: "dev routes unavailable",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
  };
  return {
    target: { capabilities: { devRoutes: true }, kind: "local", url: "http://localhost:3000" },
    results: [result],
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    passed: 0,
    failed: 0,
    scored: 0,
    skipped: 1,
    errored: 0,
  };
}

function judgedSummary(): EveEvalRunSummary {
  const result: EveEvalResult = {
    id: "quality/source",
    assertions: [
      {
        name: "judge.boolean",
        score: 0,
        severity: "soft",
        threshold: 0.8,
        passed: false,
        errored: false,
        message: 'state: {"input":"Name the source.","output":"No source."}',
        metadata: {
          question: { type: "boolean", instructions: "cites a source" },
          state: { input: "Name the source.", output: "No source." },
          answer: { type: "boolean", probability: 0 },
          usageScope: "assertion",
        },
      },
    ],
    result: {
      sessionEnded: false,
      derived: createEmptyDerivedFacts(),
      events: [],
      reply: "No source.",
      data: "No source.",
      status: "completed",
      traceContexts: [
        {
          primary: true,
          sessionId: "session-1",
          spanId: "0123456789abcdef",
          traceFlags: 1,
          traceId: "0123456789abcdef0123456789abcdef",
        },
      ],
    },
    verdict: "scored",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
  };
  return {
    target: { capabilities: { devRoutes: true }, kind: "local", url: "http://localhost:3000" },
    results: [result],
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    passed: 0,
    failed: 0,
    scored: 1,
    skipped: 0,
    errored: 0,
  };
}
