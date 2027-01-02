import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  collectWorkflowStressMetrics,
  createWorkflowStressReport,
  renderWorkflowStressMarkdown,
} from "./workflow-stress-report.mjs";

const PREFIX = "EVE_WORKFLOW_STRESS_METRIC=";

test("builds a report from eval artifact metrics", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-workflow-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const artifactDirectory = join(root, "2026-08-31", "evals");
  await mkdir(artifactDirectory, { recursive: true });

  await writeArtifact(artifactDirectory, "sequential.json", {
    fixture: "agent-workflow-stress",
    samples: Array.from({ length: 100 }, (_, index) => ({
      durationMs: 1_000 + index * 10,
      turnNumber: index + 1,
    })),
    scenario: "sequential",
    schemaVersion: 1,
    unit: "milliseconds",
  });
  await writeArtifact(artifactDirectory, "concurrent.json", {
    batches: [
      {
        batchDurationMs: 1_200,
        samples: [
          { durationMs: 1_000, sessionNumber: 1 },
          { durationMs: 1_200, sessionNumber: 2 },
        ],
        turnNumber: 1,
      },
      {
        batchDurationMs: 900,
        samples: [
          { durationMs: 800, sessionNumber: 1 },
          { durationMs: 900, sessionNumber: 2 },
        ],
        turnNumber: 2,
      },
    ],
    fixture: "agent-workflow-stress",
    scenario: "concurrent",
    schemaVersion: 1,
    unit: "milliseconds",
  });

  const metrics = await collectWorkflowStressMetrics(root);
  const report = createWorkflowStressReport(metrics, { sha: "abc123" });
  const markdown = renderWorkflowStressMarkdown(report);

  assert.equal(report.scenarios.sequential.allTurns.count, 100);
  assert.equal(report.scenarios.sequential.allTurns.meanMs, 1_495);
  assert.equal(report.scenarios.sequential.sequentialTurnOrderSlopeMsPerTurn, 10);
  assert.equal(report.scenarios.concurrent.firstTurns.p50Ms, 1_100);
  assert.match(markdown, /Sequential warm turn-order slope: \*\*10\.00 ms\/turn\*\*/);
  assert.match(markdown, /sha=`abc123`/);
});

test("rejects artifacts without both stress scenarios", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-workflow-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeArtifact(join(root, "2026-08-31", "evals"), "sequential.json", {
    fixture: "agent-workflow-stress",
    samples: [{ durationMs: 1_000, turnNumber: 1 }],
    scenario: "sequential",
    schemaVersion: 1,
    unit: "milliseconds",
  });

  await assert.rejects(collectWorkflowStressMetrics(root), /missing the concurrent scenario/);
});

test("does not combine scenarios from different eval runs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-workflow-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const olderRun = join(root, "2026-08-30", "evals");
  const latestRun = join(root, "2026-08-31", "evals");

  await writeArtifact(olderRun, "sequential.json", sequentialMetric());
  await writeArtifact(olderRun, "concurrent.json", concurrentMetric());
  await writeArtifact(latestRun, "sequential.json", sequentialMetric());

  await assert.rejects(
    collectWorkflowStressMetrics(root),
    /2026-08-31.*missing the concurrent scenario/,
  );
});

async function writeArtifact(directory, name, metric) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, name),
    JSON.stringify({ result: { logs: [`${PREFIX}${JSON.stringify(metric)}`] } }),
  );
}

function sequentialMetric() {
  return {
    fixture: "agent-workflow-stress",
    samples: [{ durationMs: 1_000, turnNumber: 1 }],
    scenario: "sequential",
    schemaVersion: 1,
    unit: "milliseconds",
  };
}

function concurrentMetric() {
  return {
    batches: [
      {
        batchDurationMs: 1_000,
        samples: [{ durationMs: 1_000, sessionNumber: 1 }],
        turnNumber: 1,
      },
      {
        batchDurationMs: 900,
        samples: [{ durationMs: 900, sessionNumber: 1 }],
        turnNumber: 2,
      },
    ],
    fixture: "agent-workflow-stress",
    scenario: "concurrent",
    schemaVersion: 1,
    unit: "milliseconds",
  };
}

test("builds a schemaVersion 2 report with per-kind and per-phase summaries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-prod-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const artifactDirectory = join(root, "2026-12-28", "evals");

  await writeArtifact(artifactDirectory, "dynamic-catalog-scale.json", {
    fixture: "agent-production-stress",
    metadata: { dynamicInstructions: 80, dynamicTools: 200 },
    samples: [
      {
        durationMs: 120,
        kind: "cold",
        phases: { call: 10, instructions: 25, model: 5, request: 4, tools: 40, turnContext: 6 },
        turnNumber: 1,
      },
      {
        durationMs: 40,
        kind: "warm",
        phases: { call: 8, instructions: 6, model: 2, request: 3, tools: 12, turnContext: 2 },
        turnNumber: 2,
      },
      {
        durationMs: 80,
        kind: "memo-update",
        phases: { call: 9, instructions: 18, model: 3, request: 3, tools: 28, turnContext: 4 },
        turnNumber: 3,
      },
    ],
    scenario: "dynamic-catalog-scale",
    schemaVersion: 2,
    unit: "milliseconds",
  });
  await writeArtifact(artifactDirectory, "long-horizon-compaction.json", {
    fixture: "agent-production-stress",
    samples: [
      {
        durationMs: 220,
        kind: "compaction",
        phases: { call: 90, compact: 75, request: 5, tools: 4 },
        turnNumber: 10,
      },
    ],
    scenario: "long-horizon-compaction",
    schemaVersion: 2,
    unit: "milliseconds",
  });

  const metrics = await collectWorkflowStressMetrics(root, {
    fixture: "agent-production-stress",
  });
  const report = createWorkflowStressReport(metrics, { model: "mock", sha: "def456" });
  const markdown = renderWorkflowStressMarkdown(report);

  assert.equal(report.schemaVersion, 2);
  assert.equal(report.fixture, "agent-production-stress");
  assert.equal(report.scenarios["dynamic-catalog-scale"].allTurns.count, 3);
  assert.equal(report.scenarios["dynamic-catalog-scale"].allTurns.p50Ms, 80);
  assert.equal(report.scenarios["dynamic-catalog-scale"].byKind.cold.p50Ms, 120);
  assert.equal(report.scenarios["dynamic-catalog-scale"].byKind["memo-update"].maxMs, 80);
  assert.equal(report.scenarios["dynamic-catalog-scale"].phases.tools.p50Ms, 28);
  assert.equal(report.scenarios["long-horizon-compaction"].phases.compact.p50Ms, 75);
  assert.match(markdown, /Production stress performance \(`agent-production-stress`\)/);
  assert.match(markdown, /\| `dynamic-catalog-scale` \| `memo-update` \| 1 \| 80\.0 ms \|/);
  assert.match(markdown, /\| `long-horizon-compaction` \| `compact` \| 1 \| 75\.0 ms \|/);
  assert.match(markdown, /sha=`def456`/);
});

test("filters v2 metrics by fixture and rejects malformed phase durations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-prod-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const artifactDirectory = join(root, "2026-12-28", "evals");

  await writeArtifact(artifactDirectory, "other.json", {
    fixture: "other-fixture",
    samples: [{ durationMs: 50, kind: "warm", turnNumber: 1 }],
    scenario: "other",
    schemaVersion: 2,
    unit: "milliseconds",
  });

  await assert.rejects(
    collectWorkflowStressMetrics(root, { fixture: "agent-production-stress" }),
    /Missing Workflow stress metrics for fixture "agent-production-stress"/,
  );

  await writeArtifact(artifactDirectory, "bad-phase.json", {
    fixture: "agent-production-stress",
    samples: [{ durationMs: 50, kind: "warm", phases: { tools: -1 }, turnNumber: 1 }],
    scenario: "broken",
    schemaVersion: 2,
    unit: "milliseconds",
  });

  await assert.rejects(
    collectWorkflowStressMetrics(root, { fixture: "agent-production-stress" }),
    /Invalid Workflow stress sample phase duration/,
  );
});

test("tags WorldActor stress reports with host metadata and heading", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-world-stress-report-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const artifactDirectory = join(root, "2026-08-31", "evals");

  await writeArtifact(artifactDirectory, "sequential.json", {
    fixture: "agent-workflow-stress",
    samples: [
      { durationMs: 1_500, turnNumber: 1 },
      { durationMs: 1_000, turnNumber: 2 },
    ],
    scenario: "sequential",
    schemaVersion: 1,
    unit: "milliseconds",
  });
  await writeArtifact(artifactDirectory, "concurrent.json", concurrentMetric());

  const metrics = await collectWorkflowStressMetrics(root);
  const report = createWorkflowStressReport(metrics, { host: "world", sha: "fedcba" });
  const markdown = renderWorkflowStressMarkdown(report);

  assert.equal(report.metadata.host, "world");
  assert.match(markdown, /^## WorldActor stress performance/m);
  assert.match(markdown, /host=`world`/);
});
