import test from "node:test";
import assert from "node:assert/strict";
import {
  missingExpectedFixtures,
  planFor,
  selectReleaseBuilds,
} from "./import-stress-artifacts.mjs";

const archive = (
  runId,
  attempt,
  headSha,
  createdAt,
  { fixture, artifactName = "workflow-stress-performance" } = {},
) => ({
  ...(fixture !== undefined ? { fixture } : {}),
  workflow_run: { id: runId, attempt, head_sha: headSha },
  artifact: { name: artifactName, created_at: createdAt },
});
test("keeps the latest attempt on each merged release PR's final head, oldest release first", () => {
  const builds = selectReleaseBuilds(
    [
      archive(4, 1, "next", "2026-10-02T01:00:00Z"),
      // An attempt the mirror could not read is never chosen.
      archive(4, null, "next", "2026-10-02T02:00:00Z"),
      // An earlier push of the same release PR: same version, different code.
      archive(1, 1, "earlier", "2026-10-01T01:00:00Z"),
      archive(2, 1, "final", "2026-10-01T02:00:00Z"),
      archive(2, 2, "final", "2026-10-01T03:00:00Z"),
      // A release PR that closed without merging published nothing.
      archive(3, 1, "abandoned", "2026-10-01T04:00:00Z"),
    ],
    new Map([
      ["final", { number: 10, merge_commit_sha: "merge-10" }],
      ["next", { number: 11, merge_commit_sha: "merge-11" }],
    ]),
  );
  assert.deepEqual(
    builds.map(({ metadata, pull, archives }) => [
      pull.number,
      metadata.workflow_run.id,
      metadata.workflow_run.attempt,
      archives.map((item) => item.fixture),
    ]),
    [
      [10, 2, 2, ["agent-workflow-stress"]],
      [11, 4, 1, ["agent-workflow-stress"]],
    ],
  );
});

test("combines workflow and production stress archives per release PR across re-run attempts", () => {
  const builds = selectReleaseBuilds(
    [
      archive(5, 1, "both", "2026-12-29T01:00:00Z", {
        fixture: "agent-workflow-stress",
        artifactName: "workflow-stress-performance",
      }),
      // Re-running only the failed production-stress job uploads attempt 2 on the same run.
      archive(5, 2, "both", "2026-12-29T01:15:00Z", {
        fixture: "agent-production-stress",
        artifactName: "production-stress-performance",
      }),
    ],
    new Map([["both", { number: 20, merge_commit_sha: "merge-20" }]]),
  );
  assert.equal(builds.length, 1);
  assert.equal(builds[0].metadata.workflow_run.id, 5);
  assert.equal(builds[0].metadata.workflow_run.attempt, 2);
  assert.deepEqual(
    builds[0].archives.map((item) => [item.fixture, item.workflow_run.attempt]),
    [
      ["agent-workflow-stress", 1],
      ["agent-production-stress", 2],
    ],
  );

  const plan = planFor({
    metadata: builds[0].metadata,
    sha: "a".repeat(40),
    fixtures: [
      {
        fixture: "agent-workflow-stress",
        dir: "e2e/fixtures/agent-workflow-stress",
        evalIds: ["sequential-workflow-turns"],
        digest: "1".repeat(64),
      },
      {
        fixture: "agent-production-stress",
        dir: "e2e/fixtures/agent-production-stress",
        evalIds: ["dynamic-catalog-scale"],
        digest: "2".repeat(64),
      },
    ],
  });
  assert.deepEqual(plan.registry.mock_fixtures, [
    "agent-workflow-stress",
    "agent-production-stress",
  ]);
  assert.deepEqual(
    plan.legs.map((leg) => leg.leg_id),
    [
      "mock__agent-workflow-stress__mock__vercel__1",
      "mock__agent-production-stress__mock__vercel__1",
    ],
  );
});

test("flags missing expected stress fixtures so incomplete releases wait instead of freezing", () => {
  assert.deepEqual(
    missingExpectedFixtures({
      expectedFixtures: ["agent-workflow-stress", "agent-production-stress"],
      presentFixtures: ["agent-workflow-stress"],
    }),
    ["agent-production-stress"],
  );
  assert.deepEqual(
    missingExpectedFixtures({
      expectedFixtures: ["agent-workflow-stress"],
      presentFixtures: ["agent-workflow-stress"],
    }),
    [],
  );
});
