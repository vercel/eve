import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareHarnesses,
  MAX_COMPARED_JOBS,
  renderHarnessComparison,
  type HarnessComparison,
} from "./harness-comparison.ts";
import { HARNESSES } from "./harness-names.ts";
import { MAX_REFERENCE_HARNESSES } from "./result-store.ts";
import { summarizeComparison, type ComparisonSummary } from "./comparison-statistics.ts";
import { aggregateTasks } from "./report.ts";
import { summarize, type JobProvenance, type JobResult, type TrialResult } from "./result.ts";

const model = "google/gemini-3.8-flash";
const harnesses = ["eve", "codex", "opencode"] as const;

function job(harness: string, attempts = 4, tasks = ["task-b", "task-a"]): JobResult {
  const trials = tasks.flatMap((task) =>
    Array.from({ length: attempts }, (_, index): TrialResult => ({
      task,
      attempt: index + 1,
      harness,
      model,
      reward: index % 2,
      agent: { status: "completed", exitCode: 0, durationMs: 1000 + index * 1000 },
      verifier: { status: "completed", exitCode: 0, durationMs: 500 },
      sessionMetrics: [{ toolCallsPerTurn: [0, 2] }],
      usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0 },
      startedAt: "2026-09-19T00:00:00.000Z",
      finishedAt: "2026-09-19T00:00:05.000Z",
    })),
  );
  const index = Math.max(0, harnesses.indexOf(harness as (typeof harnesses)[number]));
  const bundle =
    harness === "eve"
      ? {
          key: "eve-bundle",
          source: { gitSha: "a".repeat(40), agentSha256: "agent-digest" },
          model,
          reasoning: "authored",
        }
      : harness === "codex"
        ? {
            key: "codex-bundle",
            package: "@openai/codex",
            version: "0.120.0",
            model,
            protocol: "responses",
          }
        : {
            key: "opencode-bundle",
            opencodeVersion: "1.2.27",
            reasoning: null,
            nodeVersion: "24.19.0",
          };
  return {
    job: `run-${harness}`,
    harness,
    model,
    dataset: { name: "terminal-bench", version: "2.0", commit: "d".repeat(40) },
    trials,
    summary: summarize(trials),
    provenance: {
      source: {
        repository: `example/${harness}`,
        revision: String(index + 1).repeat(40),
        path: `packages/${harness}`,
      },
      runner: {
        repository: "https://github.com/vercel-labs/eve-bench.git",
        revision: "e".repeat(40),
      },
      run: {
        repository: `example/${harness}`,
        id: String(index + 100),
        attempt: 1,
        url: `https://github.com/example/${harness}/actions/runs/${index + 100}`,
      },
      execution: {
        attempts,
        concurrency: index + 1,
        nativeBuild: true,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      harness: bundle,
      verifiers: Object.fromEntries(tasks.map((task) => [task, `verifier-${task}`])),
    },
  };
}

function provenance(result: JobResult, fields: Partial<JobProvenance>): JobResult {
  return { ...result, provenance: { ...result.provenance!, ...fields } };
}

function trials(result: JobResult, values: readonly TrialResult[]): JobResult {
  return { ...result, trials: values, summary: summarize(values) };
}

/** Offset of a section title, whether rendered as a Markdown heading, a disclosure, or a console heading. */
function sectionStart(output: string, title: string): number {
  const candidates = [`## ${title}\n`, `<summary>${title}</summary>`, `\n${title}\n`].map(
    (marker) => output.indexOf(marker),
  );
  const found = candidates.filter((position) => position >= 0);
  return found.length ? Math.min(...found) : -1;
}

function invalid(results: readonly JobResult[], pattern: RegExp): HarnessComparison {
  const comparison = compareHarnesses(results);
  // Unusable either way: a control mismatch, or a measurement gap that must not read as a zero.
  assert.equal(comparison.compatible && comparison.complete, false);
  assert.match(comparison.issues.join("\n"), pattern);
  for (const format of ["console", "markdown"] as const) {
    const output = renderHarnessComparison(comparison, format);
    assert.match(
      output,
      comparison.compatible
        ? /INCOMPLETE — controls match/u
        : /INCOMPATIBLE — comparative metrics withheld/u,
    );
    assert.doesNotMatch(output, /## Resolved|vs [a-z-]+ \||<details>|Delta/u);
  }
  return comparison;
}

test("24 trials across native eve, Codex, and OpenCode allow distinct sources, bundles, and concurrency", () => {
  const results = harnesses.map((harness) => job(harness));
  assert.equal(
    results.reduce((sum, result) => sum + result.trials.length, 0),
    24,
  );
  const before = JSON.stringify(results);
  const comparison = compareHarnesses(results);
  assert.equal(comparison.results, results);
  assert.deepEqual(comparison.issues, []);
  assert.equal(comparison.compatible, true);
  for (const format of ["console", "markdown"] as const) {
    const output = renderHarnessComparison(comparison, format);
    assert.match(output, /google\/gemini-3\.8-flash/u);
    assert.match(output, /terminal-bench@2\.0/u);
    assert.ok(output.includes(results[0]!.dataset.commit));
    const sections = [
      "Resolved",
      "Cost (USD)",
      "Input tokens",
      "Output tokens",
      "Latency (median)",
      "Contenders and provenance",
      "Method",
    ];
    const positions = sections.map((section) => sectionStart(output, section));
    assert.ok(
      positions.every(
        (position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!),
      ),
    );
    const resolved = output.slice(positions[0]!, positions[1]!);
    assert.ok(resolved.indexOf("task-a") < resolved.indexOf("task-b"));
    assert.doesNotMatch(output, /Delta|Bundle:|Execution:/u);
    for (const row of ["Total", "Per resolved", "Cached", "p90", "vs eve"])
      assert.ok(output.includes(row), row);
    assert.equal(output.match(/vs eve/gu)?.length, 5);
    assert.equal(output.match(/Model:/gu)?.length, 1);
    assert.equal(output.match(/Dataset:/gu)?.length, 1);
    assert.equal(output.match(/google\/gemini-3\.8-flash/gu)?.length, 1);
    assert.equal(output.match(/terminal-bench@2\.0/gu)?.length, 1);
    assert.equal(output.split("\n").filter((line) => line.startsWith("- Harness:")).length, 3);
    for (const result of results) {
      assert.ok(output.includes(result.provenance!.source!.revision));
      assert.ok(output.includes(result.provenance!.source!.repository));
      assert.ok(output.includes(result.provenance!.source!.path));
      assert.ok(output.includes(result.provenance!.runner!.revision));
      assert.ok(output.includes(result.provenance!.run!.url));
      assert.ok(!output.includes(String(result.provenance!.harness.key)));
      if (format === "markdown") {
        // Contenders are columns of the metric tables; only the Contenders table lists them as rows.
        assert.equal(
          output.split("\n").filter((line) => line.startsWith(`| ${result.harness} |`)).length,
          1,
        );
        assert.ok(
          output.includes(
            `<summary>${result.harness}: 4/8 resolved, $0.00, 80 input tokens</summary>`,
          ),
        );
      }
    }
  }
  assert.equal(JSON.stringify(results), before);
});

test("cost scorecard includes per-task and pooled median cost alongside totals", () => {
  const withCosts = (harness: string, costs: readonly number[]) => {
    const base = job(harness, 2);
    return trials(
      base,
      base.trials.map((trial, index) => ({
        ...trial,
        usage: { ...trial.usage!, costUsd: costs[index]! },
      })),
    );
  };
  const comparison = compareHarnesses([
    withCosts("eve", [0.01, 0.03, 0.05, 0.09]),
    withCosts("codex", [0.02, 0.04, 0.06, 0.1]),
  ]);
  assert.deepEqual(comparison.issues, []);
  const summary = summarizeComparison(comparison.results, ["eve", "codex"]);
  assert.equal(summary.scores[0]!.costUsd, 0.18);
  assert.equal(summary.scores[0]!.medianCostUsd, 0.04);
  assert.deepEqual(
    summary.tasks.map((row) => row.cells[0]!.medianCostUsd?.toFixed(2)),
    ["0.07", "0.02"],
  );
  for (const format of ["markdown", "console"] as const) {
    const output = renderHarnessComparison(comparison, format);
    const cost = output.slice(
      sectionStart(output, "Cost (USD)"),
      sectionStart(output, "Input tokens"),
    );
    assert.match(cost, /\$0\.18/);
    assert.match(cost, /\$0\.040 \(\$0\.020 median\/trial\)/);
    assert.match(cost, /\$0\.14 \(\$0\.070 median\/trial\)/);
    assert.match(cost, /Median\/trial[^\n]*\$0\.040[^\n]*\$0\.050/);
    assert.match(cost, /vs eve/);
  }
});

test("human output omits large bundle details while canonical JSON retains them", () => {
  const details = "bundle-detail-only".repeat(1000);
  const results = harnesses.map((harness) => {
    const result = job(harness);
    return provenance(result, { harness: { ...result.provenance!.harness, details } });
  });
  const comparison = compareHarnesses(results);
  for (const format of ["console", "markdown"] as const) {
    const output = renderHarnessComparison(comparison, format);
    assert.doesNotMatch(output, /bundle-detail-only|Bundle:|Execution:/u);
    assert.ok(output.indexOf("Task: task-a") < output.indexOf("Harness: eve"));
  }
  assert.deepEqual(JSON.parse(renderHarnessComparison(comparison, "json")).results, results);
});

test("incompatible reports show distinct model/dataset context once without comparison tables", () => {
  const b = job("codex");
  const comparison = invalid(
    [
      job("eve"),
      {
        ...b,
        model: "other/model",
        dataset: { name: "other-dataset", version: "3.0", commit: "other-commit" },
        trials: b.trials.map((trial) => ({ ...trial, model: "other/model" })),
      },
    ],
    /model mismatch/u,
  );
  for (const format of ["console", "markdown"] as const) {
    const output = renderHarnessComparison(comparison, format);
    for (const context of [
      model,
      "other/model",
      "terminal-bench@2.0",
      "other-dataset@3.0",
      "other-commit",
    ]) {
      assert.ok(output.includes(context));
    }
    assert.equal(output.match(/Model:/gu)?.length, 1);
    assert.equal(output.match(/Dataset:/gu)?.length, 1);
  }
});

test("peers and references measured at another model release are not compared", () => {
  const at = (result: JobResult, released: string) =>
    provenance(result, { modelVersion: { id: result.model, released } });
  const luna = at(job("eve"), "2026-09-22");
  assert.equal(compareHarnesses([luna, at(job("codex"), "2026-09-22")]).compatible, true);
  invalid([luna, at(job("codex"), "2026-11-01")], /model version mismatch/u);
  invalid([luna, job("codex")], /model version mismatch/u);
});

test("coverage and verifier equality are independent of ordering; same local job name is not a duplicate harness", () => {
  const a = job("eve");
  const b = job("codex", 4, ["task-a", "task-b"]);
  const comparison = compareHarnesses([a, { ...b, job: a.job, trials: [...b.trials].reverse() }]);
  assert.equal(comparison.compatible, true);
  assert.deepEqual(comparison.issues, []);
});

test("2 up to every live harness plus every reference is accepted; empty, singleton, oversized, and duplicate input is not", () => {
  assert.equal(MAX_COMPARED_JOBS, HARNESSES.length + MAX_REFERENCE_HARNESSES);
  assert.ok(MAX_COMPARED_JOBS > 9, "all 9 harness names fit, with room for references");
  for (const size of [2, 9, MAX_COMPARED_JOBS])
    assert.equal(
      compareHarnesses(Array.from({ length: size }, (_, index) => job(`harness-${index}`)))
        .compatible,
      true,
    );
  for (const size of [0, 1, MAX_COMPARED_JOBS + 1])
    invalid(
      Array.from({ length: size }, (_, index) => job(`harness-${index}`)),
      new RegExp(`2\\.\\.${MAX_COMPARED_JOBS} jobs with distinct harness identities`, "u"),
    );
  invalid([job("eve"), job("eve")], /duplicate harness/u);
});

test("one harness is several contenders when agent source or declared settings differ", () => {
  const base = job("eve");
  const settings = (value: string) => ({
    ...base,
    job: `run-${value}`,
    provenance: {
      ...base.provenance!,
      harnessSettings: { ...base.provenance!.harnessSettings, agentEnv: value },
    },
  });
  const otherAgent = {
    ...base,
    job: "run-other-agent",
    provenance: {
      ...base.provenance!,
      source: { ...base.provenance!.source!, path: "packages/other" },
    },
  };
  assert.deepEqual(compareHarnesses([base, otherAgent, settings("a"), settings("b")]).issues, []);
  invalid([settings("a"), settings("a")], /duplicate harness identity/u);
});

test("eve-family contenders must record the same runner protocol", () => {
  const protocol = (result: JobResult, runnerProtocol: number) =>
    provenance(result, {
      harnessSettings: { ...result.provenance!.harnessSettings, runnerProtocol },
    });
  // Harnesses without the eve runner record no protocol and are not held to one.
  assert.deepEqual(compareHarnesses([protocol(job("eve"), 1), job("codex")]).issues, []);
  const other = {
    ...job("eve"),
    job: "run-eve-b",
    contender: "app-b",
    provenance: {
      ...job("eve").provenance!,
      source: { ...job("eve").provenance!.source!, path: "apps/b" },
    },
  };
  assert.deepEqual(compareHarnesses([protocol(job("eve"), 1), protocol(other, 1)]).issues, []);
  invalid(
    [protocol(job("eve"), 1), protocol(other, 2)],
    /run-eve-b \(eve\): harnessSettings\.runnerProtocol mismatch with run-eve/u,
  );
});

for (const field of ["name", "version", "commit"] as const) {
  test(`dataset.${field} must match; no comparative values are rendered`, () => {
    const b = job("codex");
    invalid(
      [job("eve"), { ...b, dataset: { ...b.dataset, [field]: "different" } }],
      new RegExp(`dataset\\.${field} mismatch`, "u"),
    );
  });
}

test("models must match even when each job's trial identity is internally consistent", () => {
  const b = job("codex");
  invalid(
    [
      job("eve"),
      {
        ...b,
        model: "other/model",
        trials: b.trials.map((trial) => ({ ...trial, model: "other/model" })),
      },
    ],
    /model mismatch/u,
  );
});

for (const [field, value] of [
  ["attempts", 3],
  ["nativeBuild", false],
  ["topology", "shared-sandbox"],
  ["snapshot", false],
  ["vcpus", 8],
] as const) {
  test(`execution.${field} must match`, () => {
    const b = job("codex");
    invalid(
      [
        job("eve"),
        provenance(b, {
          execution: { ...b.provenance!.execution, [field]: value } as JobProvenance["execution"],
        }),
      ],
      new RegExp(`execution\\.${field} mismatch`, "u"),
    );
  });
}

test("false nativeBuild and snapshot controls are valid when equal", () => {
  const results = harnesses.map((harness) => {
    const result = job(harness);
    return provenance(result, {
      execution: { ...result.provenance!.execution, nativeBuild: false, snapshot: false },
    });
  });
  assert.equal(compareHarnesses(results).compatible, true);
});

test("verifier hashes and both verifier and trial task coverage must match", () => {
  const a = job("eve");
  const b = job("codex");
  invalid(
    [a, provenance(b, { verifiers: { ...b.provenance!.verifiers, "task-a": "different-hash" } })],
    /verifier hashes/u,
  );
  invalid([a, job("codex", 4, ["task-a", "other-task"])], /task.*coverage mismatch/u);
  invalid(
    [a, provenance(b, { verifiers: { "task-a": "verifier-task-a" } })],
    /missing task verifier provenance/u,
  );
  invalid(
    [
      a,
      trials(
        b,
        b.trials.filter((trial) => trial.task === "task-a"),
      ),
    ],
    /incomplete task\/attempt coverage/u,
  );
  invalid([a, trials(b, b.trials.slice(1))], /incomplete task\/attempt coverage/u);
});

test("missing provenance is rejected even when missing in every job", () => {
  invalid(
    harnesses.map((harness) => ({ ...job(harness), provenance: undefined })),
    /missing provenance/u,
  );
  for (const field of ["execution", "harness", "verifiers"] as const) {
    invalid(
      harnesses.map((harness) => provenance(job(harness), { [field]: undefined })),
      /missing/u,
    );
  }
  invalid(
    harnesses.map((harness) => provenance(job(harness), { harness: {} })),
    /missing harness bundle provenance/u,
  );
  invalid(
    harnesses.map((harness) => provenance(job(harness), { verifiers: {} })),
    /verifier hashes/u,
  );
  invalid(
    harnesses.map((harness) =>
      provenance(job(harness), { verifiers: { "task-a": "", "task-b": "hash" } }),
    ),
    /verifier hashes/u,
  );
});

test("peers without source or run provenance compare on controls alone", () => {
  // `-a pi,opencode` in a sandbox: no agent source; a laptop run: no GitHub run reference.
  const peers = ["pi", "opencode"].map((harness) =>
    provenance(job(harness), { source: undefined, run: undefined }),
  );
  const comparison = compareHarnesses(peers);
  assert.deepEqual(comparison.issues, []);
  assert.equal(comparison.compatible, true);
  const local = ["eve", "codex"].map((harness) =>
    provenance(job(harness), { run: undefined, runner: undefined }),
  );
  assert.equal(compareHarnesses(local).compatible, true);
  for (const format of ["console", "markdown"] as const) {
    assert.match(renderHarnessComparison(comparison, format), /Run: —/u);
  }
  // Topology only has to agree between peers; it is not pinned to one value.
  const shared = harnesses.map((harness) => {
    const result = job(harness);
    const execution = { ...result.provenance!.execution };
    Reflect.set(execution, "topology", "shared-sandbox");
    return provenance(result, { execution });
  });
  assert.equal(compareHarnesses(shared).compatible, true);
});

test("present source/run references and dataset identity are validated without synthesizing URLs", () => {
  const a = job("eve");
  const b = job("codex");
  for (const field of ["repository", "revision", "path"] as const) {
    invalid([a, provenance(b, { source: { ...b.provenance!.source!, [field]: " " } })], /source/u);
  }
  for (const field of ["repository", "revision"] as const) {
    invalid([a, provenance(b, { runner: { ...b.provenance!.runner!, [field]: "" } })], /runner/u);
  }
  for (const field of ["repository", "id"] as const) {
    invalid([a, provenance(b, { run: { ...b.provenance!.run!, [field]: "" } })], /run provenance/u);
  }
  for (const url of [
    "",
    "not-a-url",
    "javascript:alert(1)",
    "https://user:secret@example.com/run",
    "https://example.com/run\n",
  ]) {
    invalid([a, provenance(b, { run: { ...b.provenance!.run!, url } })], /run provenance/u);
  }
  invalid([a, provenance(b, { run: { ...b.provenance!.run!, attempt: 0 } })], /run provenance/u);
  for (const field of ["name", "version", "commit"] as const) {
    invalid(
      [a, { ...b, dataset: { ...b.dataset, [field]: "" } }],
      new RegExp(`missing dataset\\.${field}`, "u"),
    );
  }
  for (const field of ["job", "model", "harness"] as const)
    invalid([a, { ...b, [field]: "" }], /missing.*identity/u);
});

test("missing and malformed execution controls cannot compare equal by omission", () => {
  for (const field of [
    "attempts",
    "concurrency",
    "nativeBuild",
    "topology",
    "snapshot",
    "vcpus",
  ] as const) {
    const results = harnesses.map((harness) => {
      const result = job(harness);
      return provenance(result, {
        execution: { ...result.provenance!.execution, [field]: undefined },
      });
    });
    invalid(results, new RegExp(`execution\\.${field}`, "u"));
  }
  for (const field of ["attempts", "concurrency", "vcpus"] as const) {
    for (const value of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "4"]) {
      const b = job("codex");
      invalid(
        [
          job("eve"),
          provenance(b, {
            execution: { ...b.provenance!.execution, [field]: value } as JobProvenance["execution"],
          }),
        ],
        new RegExp(`execution\\.${field}`, "u"),
      );
    }
  }
});

test("incomplete, duplicate, invalid attempts and empty trials never produce comparison tables", () => {
  const a = job("eve");
  const b = job("codex");
  invalid([a, trials(b, [])], /empty trials/u);
  invalid([a, trials(b, [...b.trials, b.trials[0]!])], /duplicate task\/attempt/u);
  invalid([a, trials(b, [b.trials[1]!, ...b.trials.slice(1)])], /duplicate task\/attempt/u);
  for (const attempt of [0, -1, 0.5, 5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    invalid(
      [a, trials(b, [{ ...b.trials[0]!, attempt }, ...b.trials.slice(1)])],
      /invalid attempt identity/u,
    );
  }
  for (const reward of [null, undefined, NaN, Infinity, -Infinity, "1"]) {
    invalid(
      [a, trials(b, [{ ...b.trials[0]!, reward: reward as number | null }, ...b.trials.slice(1)])],
      /incomplete or invalid reward/u,
    );
  }
});

test("24 failed agent trials with verifier reward zero and no telemetry cannot become a baseline", () => {
  const results = harnesses.map((harness) => {
    const result = job(harness);
    return trials(
      result,
      result.trials.map((trial) => ({
        ...trial,
        reward: 0,
        agent: { ...trial.agent, status: "failed", exitCode: 1 },
        usage: undefined,
        sessionMetrics: undefined,
      })),
    );
  });
  const comparison = invalid(
    results,
    /agent failed before any model call; not a valid measured outcome/u,
  );
  assert.equal(comparison.issues.length, 24);
  // A saved "compatible and complete" claim is rechecked from the retained results.
  const forged = { ...comparison, compatible: true, complete: true, issues: [] };
  assert.match(renderHarnessComparison(forged, "markdown"), /INCOMPLETE — controls match/u);
  const saved = JSON.parse(renderHarnessComparison(forged, "json")) as HarnessComparison;
  assert.equal(saved.complete, false);
  assert.equal(saved.results.flatMap((result) => result.trials).length, 24);
  assert.equal(compareHarnesses(saved.results).complete, false);
});

test("a failed trial without a reward keeps controls compatible but marks the comparison incomplete", () => {
  const b = job("codex");
  const refused = trials(
    b,
    b.trials.map((trial, index) =>
      index === 0
        ? {
            ...trial,
            reward: null,
            agent: { ...trial.agent, status: "failed" as const, exitCode: 1 },
          }
        : trial,
    ),
  );
  const comparison = compareHarnesses([job("eve"), refused]);
  assert.equal(comparison.compatible, true);
  assert.equal(comparison.complete, false);
  assert.match(comparison.issues.join("\n"), /incomplete or invalid reward/u);
  // The offline table still withholds rather than printing the gap as a zero, and says why.
  const output = renderHarnessComparison(comparison, "markdown");
  assert.match(
    output,
    /INCOMPLETE — controls match, but unmeasured trials leave gaps; comparative metrics withheld/u,
  );
  assert.doesNotMatch(output, /INCOMPATIBLE/u);
});

test("even one skipped agent invalidates a comparison despite finite rewards and telemetry", () => {
  for (const reward of [0, 1]) {
    const b = job("codex");
    invalid(
      [
        job("eve"),
        trials(b, [
          { ...b.trials[0]!, agent: { ...b.trials[0]!.agent, status: "skipped" }, reward },
          ...b.trials.slice(1),
        ]),
      ],
      /agent skipped/u,
    );
  }
});

test("a failed agent that reached the model is a measured outcome scored by its verifier", () => {
  for (const reward of [0, 1]) {
    const b = job("codex");
    const failed = trials(b, [
      { ...b.trials[0]!, agent: { ...b.trials[0]!.agent, status: "failed", exitCode: 1 }, reward },
      ...b.trials.slice(1),
    ]);
    const comparison = compareHarnesses([job("eve"), failed]);
    assert.deepEqual(comparison.issues, []);
    assert.equal(comparison.complete, true);
  }
});

test("completed zero scores and timed-out budget outcomes remain valid, including failed verifiers and legacy missing telemetry", () => {
  for (const status of ["completed", "timeout"] as const) {
    for (const verifierStatus of ["completed", "failed"] as const) {
      const results = harnesses.map((harness) => {
        const result = job(harness, 1, ["zero-score"]);
        return trials(
          result,
          result.trials.map((trial) => ({
            ...trial,
            reward: 0,
            agent: { ...trial.agent, status, exitCode: status === "timeout" ? null : 0 },
            verifier: {
              ...trial.verifier,
              status: verifierStatus,
              exitCode: verifierStatus === "failed" ? 1 : 0,
            },
            usage: undefined,
            sessionMetrics: undefined,
          })),
        );
      });
      const comparison = compareHarnesses(results);
      assert.equal(comparison.compatible, true);
      assert.deepEqual(comparison.issues, []);
      const output = renderHarnessComparison(comparison, "markdown");
      assert.ok(output.includes("| Total | 0/1 (0%) | 0/1 (0%) | 0/1 (0%) |"));
      // Legacy results without usage stay unavailable, never an assumed zero.
      assert.equal(output.match(/\| Total \| — \| — \| — \|/gu)?.length, 3);
      assert.ok(output.includes("| All trials | 1.0s | 1.0s | 1.0s |"));
      const b = results[1]!;
      invalid(
        [results[0]!, trials(b, [{ ...b.trials[0]!, reward: null }])],
        /incomplete or invalid reward/u,
      );
    }
  }
});

for (const field of ["harness", "model"] as const) {
  test(`trial ${field} identity must match its job`, () => {
    const b = job("codex");
    invalid(
      [job("eve"), trials(b, [{ ...b.trials[0]!, [field]: "different" }, ...b.trials.slice(1)])],
      new RegExp(`trial ${field} identity mismatch`, "u"),
    );
  });
}

test("per-attempt interaction totals sum across sessions before taking medians across attempts", () => {
  const results = harnesses.map((harness) => {
    const result = job(harness, 2, ["metric-task"]);
    const values = result.trials.map((trial, index): TrialResult => ({
      ...trial,
      agent: { ...trial.agent, durationMs: index === 0 ? 1000 : 3000 },
      sessionMetrics: (index === 0 ? [[0], [2, 10]] : [[3, 3, 3]]).map((toolCallsPerTurn) => ({
        toolCallsPerTurn,
      })),
      usage: { ...trial.usage!, inputTokens: index === 0 ? 10 : 20 },
    }));
    return {
      ...trials(result, values),
      summary: { tasks: 999, attempts: 999, resolved: 999, meanReward: 999 },
    };
  });
  const row = aggregateTasks(results[0]!)[0]!;
  assert.deepEqual(
    [
      row.score,
      row.resolved,
      row.incomplete,
      row.latencyMs,
      row.turns,
      row.toolCallsPerSession,
      row.toolCallsPerTurn,
      row.inputTokens,
    ],
    [0.5, 1, 0, 2000, 2, 9, 3, 30],
  );
  const comparison = compareHarnesses(results);
  assert.equal(comparison.compatible, true);
  const markdown = renderHarnessComparison(comparison, "markdown");
  const consoleReport = renderHarnessComparison(comparison, "console");
  for (const row of [
    "Total|1/2 (50%)",
    "Total|$0.00",
    "Total|30",
    "Total|2",
    "All trials|2.0s",
    "p90|2.8s",
  ]) {
    const [label, value] = row.split("|");
    assert.ok(markdown.includes(`| ${label} | ${value} | ${value} | ${value} |`), row);
    assert.ok(
      consoleReport.split("\n").some(
        (line) =>
          line
            .trim()
            .split(/\s{2,}/u)
            .join("|") === `${label}|${value}|${value}|${value}`,
      ),
      row,
    );
  }
  assert.doesNotMatch(markdown + consoleReport, /999/u);
});

test("comparison labels change presentation without replacing harness identity", () => {
  const comparison = compareHarnesses([job("eve@0.64.0"), job("eve+local-delegates")]);
  const output = renderHarnessComparison(comparison, "markdown", ["d0", "v"]);
  assert.match(output, /\| Contender \|/u);
  assert.match(output, /\| d0 \|/u);
  assert.match(output, /\| v \|/u);
  assert.match(output, /Contender: d0 \\\| Harness: eve@0\.64\.0/u);
  assert.match(output, /Contender: v \\\| Harness: eve\+local-delegates/u);
  assert.doesNotMatch(output, /\| eve@0\.64\.0 \|/u);
});

test("two eve arms keep harness eve and are told apart by their recorded contender", () => {
  const arm = (contender: string) => ({
    ...job("eve"),
    job: contender,
    contender,
    provenance: { ...job("eve").provenance!, harnessSettings: { agentEnv: contender } },
  });
  const comparison = compareHarnesses([arm("v2"), arm("v2[V2_DELEGATION=subagents]")]);
  assert.equal(comparison.compatible, true, comparison.issues.join("\n"));
  const output = renderHarnessComparison(comparison, "markdown");
  assert.match(output, /Contender: v2 \\\| Harness: eve/u);
  assert.match(output, /\| v2\\\[V2\\_DELEGATION=subagents\\\] \|/u);
});

test("missing metrics use em dashes, genuine zero stays zero, and partial coverage is not filled in", () => {
  const results = harnesses.map((harness) => {
    const result = job(harness, 2, ["task"]);
    return trials(
      result,
      result.trials.map((trial, index) => {
        const agent = { ...trial.agent };
        if (harness === "eve") {
          agent.durationMs = 0;
        } else {
          Reflect.set(agent, "durationMs", undefined);
        }
        return {
          ...trial,
          reward: 0,
          agent,
          sessionMetrics:
            harness === "codex" || (harness === "opencode" && index === 1)
              ? undefined
              : [{ toolCallsPerTurn: [0] }],
          usage:
            harness === "codex" || (harness === "opencode" && index === 1)
              ? undefined
              : { ...trial.usage!, inputTokens: 0 },
        };
      }),
    );
  });
  const comparison = compareHarnesses(results);
  assert.equal(comparison.compatible, true);
  const output = renderHarnessComparison(comparison, "markdown");
  const section = (title: string) =>
    output.slice(
      sectionStart(output, title),
      output.indexOf("\n## ", sectionStart(output, title) + 1),
    );
  assert.ok(section("Cost (USD)").includes("| Total | $0.00 | — | — |"));
  assert.ok(section("Input tokens").includes("| Total | 0 | — | — |"));
  assert.ok(section("Latency (median)").includes("| All trials | 0.0s | — | — |"));
  // A ratio against a zero or missing side is unavailable rather than infinite or filled in.
  assert.ok(section("Input tokens").includes("| vs eve | baseline | — | — |"));
  assert.ok(section("Resolved").includes("| vs eve | baseline | 0.0 pp, p —, inconclusive |"));
});

test("empty recorded sessions preserve zero turns and calls without inventing per-turn samples", () => {
  const results = harnesses.map((harness) => {
    const result = job(harness, 1, ["empty-session"]);
    return trials(
      result,
      result.trials.map((trial) => ({
        ...trial,
        sessionMetrics: [{ toolCallsPerTurn: [] }],
      })),
    );
  });
  assert.equal(compareHarnesses(results).compatible, true);
  for (const result of results) {
    const row = aggregateTasks(result)[0]!;
    assert.deepEqual(
      [
        row.sessionsPerAttempt,
        row.turns,
        row.turnsPerAttempt,
        row.toolCallsPerSession,
        row.toolCallsPerTurn,
      ],
      [1, 0, 0, 0, null],
    );
  }
});

test("all untrusted headings, metadata, table cells, and issues escape Markdown and terminal controls", () => {
  const hostile = "x|<b>*[link](https://example.com)`\n\r\u001b[31m\u009b1m\u202e";
  const results = [job(hostile, 1, [hostile]), job("codex", 1, [hostile])].map((result) => ({
    ...result,
    job: hostile,
    model: hostile,
    dataset: { name: hostile, version: hostile, commit: hostile },
    trials: result.trials.map((trial) => ({ ...trial, model: hostile })),
    provenance: {
      ...result.provenance!,
      source: { repository: hostile, revision: hostile, path: hostile },
      runner: { repository: hostile, revision: hostile },
      run: {
        ...result.provenance!.run!,
        repository: hostile,
        id: hostile,
        url: "https://example.com/run?x=1&y=2",
      },
      harness: { key: hostile },
    },
  }));
  const comparison = compareHarnesses(results);
  assert.equal(comparison.compatible, true);
  for (const checked of [comparison, compareHarnesses([results[0]!, results[0]!])]) {
    const markdown = renderHarnessComparison(checked, "markdown");
    const consoleReport = renderHarnessComparison(checked, "console");
    assert.ok(markdown.includes("x\\|&lt;b&gt;\\*\\[link\\](https://example.com)\\`"));
    assert.ok(markdown.includes("https://example.com/run?x=1&amp;y=2"));
    assert.ok(consoleReport.includes("\\u001b"));
    assert.ok(consoleReport.includes("\\u202e"));
    // oxlint-disable-next-line no-control-regex
    assert.doesNotMatch(markdown + consoleReport, /[\r\u001b\u009b\u202e]/u);
    assert.doesNotMatch(markdown, /<b>|(?<!\\)\[link(?<!\\)\]/u);
  }
});

test("JSON preserves canonical results, metrics, and provenance for a baseline and revalidates compatibility", () => {
  const results = harnesses.map((harness) => job(harness));
  const comparison = compareHarnesses(results);
  const output = renderHarnessComparison(comparison, "json");
  const saved = JSON.parse(output) as HarnessComparison & { summary: ComparisonSummary };
  assert.deepEqual({ ...saved, summary: undefined }, { ...comparison, summary: undefined });
  assert.deepEqual(saved.summary, summarizeComparison(results, [...harnesses]));
  assert.equal(saved.summary.baseline, "eve");
  assert.deepEqual(saved.results, results);
  assert.deepEqual(compareHarnesses(saved.results), comparison);
  const incompatible = compareHarnesses([results[0]!, { ...results[1]!, model: "other/model" }]);
  const forged = { ...incompatible, compatible: true, issues: [] };
  // Withheld comparisons carry no summary to be mistaken for a measurement.
  assert.deepEqual(JSON.parse(renderHarnessComparison(forged, "json")), incompatible);
  assert.match(renderHarnessComparison(forged, "console"), /INCOMPATIBLE/u);
  assert.doesNotMatch(renderHarnessComparison(forged, "markdown"), /## Resolved/u);
  assert.deepEqual(
    JSON.parse(
      renderHarnessComparison({ ...comparison, compatible: false, issues: ["stale"] }, "json"),
    ),
    JSON.parse(output),
  );
});

test("the Total rows aggregate every trial of each contender", () => {
  const results = [job("eve"), job("codex")];
  const output = renderHarnessComparison(compareHarnesses(results), "markdown");
  // Two tasks x four attempts with rewards 0,1,0,1 per task.
  assert.ok(output.includes("| task-a | 2/4 | 2/4 |"));
  assert.ok(output.includes("| Total | 4/8 (50%) | 4/8 (50%) |"));
  assert.ok(output.includes("| Total | 80 | 80 |"));
  assert.match(output, /2 contenders × 2 tasks × 4 attempts\. Each vs eve row/u);
});

test("a compaction table follows the metric tables only when a contender reports compaction", () => {
  const eve = job("eve", 2, ["task"]);
  const withCompaction = trials(
    eve,
    eve.trials.map((trial) => ({
      ...trial,
      compaction: {
        count: 1,
        failed: 0,
        triggerTokens: [100_000],
        latencyMs: [2000],
        postCompaction: { steps: 5, inputTokens: 100, cachedTokens: 50 },
        overflowErrors: 0,
      },
    })),
  );
  const comparison = compareHarnesses([withCompaction, job("codex", 2, ["task"])]);
  const markdown = renderHarnessComparison(comparison, "markdown");
  assert.ok(markdown.includes("## Compaction\n"));
  assert.ok(markdown.includes("| `eve` | 1 | 100K | 2.0s | 50.0% | 0 | 0 |"));
  assert.ok(markdown.includes("| `codex` | — | — | — | — | — | — |"));
  assert.ok(sectionStart(markdown, "Compaction") < markdown.indexOf("<summary>eve: 1/2 resolved"));
  const consoleReport = renderHarnessComparison(comparison, "console");
  assert.match(consoleReport, /\nCompaction\n\nHarness {2}Compactions per trial/u);
  assert.doesNotMatch(consoleReport, /`eve`/u);
  assert.doesNotMatch(
    renderHarnessComparison(compareHarnesses([job("eve"), job("codex")]), "markdown"),
    /Compaction/u,
  );
});

test("each contender's runs collapse into one table with grader feedback on unresolved attempts", () => {
  const base = job("eve", 2, ["task"]);
  const long = `first line\n\n${"x".repeat(300)}`;
  const results = [
    trials(
      base,
      base.trials.map((trial) => ({
        ...trial,
        feedback: trial.reward === 1 ? "looks fine" : long,
      })),
    ),
    job("codex", 2, ["task"]),
  ];
  const markdown = renderHarnessComparison(compareHarnesses(results), "markdown");
  const runs = markdown.slice(markdown.indexOf("<summary>eve:"), markdown.indexOf("</details>"));
  assert.match(runs, /^<summary>eve: 1\/2 resolved, \$0\.00, 20 input tokens<\/summary>/u);
  assert.ok(runs.includes("Run: https://github.com/example/eve/actions/runs/100"));
  assert.ok(
    runs.includes(`| task | 1 | no | $0.00 | 10 | 1 | 1.0s | first line ${"x".repeat(228)}… |`),
  );
  assert.ok(runs.includes("| task | 2 | yes | $0.00 | 10 | 1 | 2.0s |  |"));
  assert.doesNotMatch(runs, /looks fine/u);
  const consoleReport = renderHarnessComparison(compareHarnesses(results), "console");
  assert.doesNotMatch(consoleReport, /<details>|<summary>/u);
  assert.ok(consoleReport.includes("eve: 1/2 resolved"));
});

test("the shared-outcome cost share needs every contender's cost; an unknown cost is not a zero", () => {
  const solved = (result: JobResult, costUsd?: number) =>
    trials(
      result,
      result.trials.map((trial) => {
        const usage: {
          inputTokens: number;
          outputTokens: number;
          cachedTokens: number;
          costUsd?: number;
        } = {
          inputTokens: 10,
          outputTokens: 1,
          cachedTokens: 0,
        };
        if (costUsd !== undefined) usage.costUsd = costUsd;
        return { ...trial, reward: 1, usage };
      }),
    );
  const known = renderHarnessComparison(
    compareHarnesses([solved(job("eve"), 0.5), solved(job("codex"), 0.25)]),
    "console",
  );
  assert.match(
    known,
    /2 of 2 tasks gave every contender the same outcome on every attempt \(100% of total cost\)\./u,
  );
  const unknown = renderHarnessComparison(
    compareHarnesses([solved(job("eve"), 0.5), solved(job("codex"))]),
    "console",
  );
  assert.match(unknown, /2 of 2 tasks gave every contender the same outcome on every attempt\./u);
  assert.doesNotMatch(unknown, /of total cost/u);
});

test("a harness's explicit reachedModel signal makes a failed trial without usage a measured zero", () => {
  const b = job("codex");
  const failedWithout = (extra: Partial<TrialResult>) =>
    trials(
      b,
      b.trials.map((trial, index) => {
        if (index !== 0) return trial;
        const { usage: _usage, ...rest } = trial;
        return {
          ...rest,
          reward: 0,
          agent: { ...trial.agent, status: "failed" as const, exitCode: 1 },
          ...extra,
        };
      }),
    );
  const unknown = compareHarnesses([job("eve"), failedWithout({})]);
  assert.equal(unknown.complete, false);
  assert.match(unknown.issues.join("\n"), /task-b attempt 1: agent failed before any model call/u);
  const reached = compareHarnesses([job("eve"), failedWithout({ reachedModel: true })]);
  assert.deepEqual(reached.issues, []);
  assert.equal(reached.complete, true);
});

test("cross-harness comparisons require matching subjectEve provenance when recorded", () => {
  const a = provenance(job("claude-code"), {
    subjectEve: { spec: "https://pkg.eve.dev/aaa/eve.tgz" },
  });
  const bSame = provenance(job("codex"), {
    subjectEve: { spec: "https://pkg.eve.dev/aaa/eve.tgz" },
  });
  const bDiffSpec = provenance(job("codex"), {
    subjectEve: { spec: "https://pkg.eve.dev/bbb/eve.tgz" },
  });
  const bMissing = job("codex");
  assert.deepEqual(compareHarnesses([a, bSame]).issues, []);
  assert.match(compareHarnesses([a, bDiffSpec]).issues.join("\n"), /subjectEve mismatch/u);
  assert.match(compareHarnesses([a, bMissing]).issues.join("\n"), /subjectEve mismatch/u);
});
