import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classifyPrRuns, evaluatePrRunGate, runFromEnv } from "./pr-run-gate.mjs";

const silentLog = {
  info() {},
  warn() {},
};

function makeRun({
  id,
  status = "in_progress",
  conclusion = null,
  event = "pull_request",
  headSha = "aaaa1111",
  baseSha = "bbbb2222",
  prNumber = 7587,
  includePullRequests = true,
}) {
  return {
    id,
    status,
    conclusion,
    event,
    head_sha: headSha,
    pull_requests: includePullRequests
      ? [
          {
            number: prNumber,
            head: { sha: headSha },
            base: { sha: baseSha },
          },
        ]
      : [],
  };
}

function createMockFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    const next =
      typeof responses === "function" ? responses(String(url), options) : responses.shift();
    if (next instanceof Error) throw next;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      async json() {
        return next.body ?? {};
      },
    };
  };
  return { fetchImpl, calls };
}

test("classifyPrRuns marks duplicate when an older run for the same (head_sha, base_sha) is in_progress", () => {
  const result = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: "aaaa1111",
    baseSha: "bbbb2222",
    runs: [
      makeRun({ id: 200, status: "in_progress" }),
      makeRun({ id: 150, status: "in_progress" }),
    ],
  });

  assert.equal(result.duplicate, true);
  assert.equal(result.duplicateOfRunId, 150);
  assert.deepEqual(result.supersededRunIds, []);
});

test("classifyPrRuns marks duplicate when an older run for the same (head_sha, base_sha) is queued or completed with success", () => {
  for (const older of [
    makeRun({ id: 150, status: "queued" }),
    makeRun({ id: 151, status: "completed", conclusion: "success" }),
  ]) {
    const result = classifyPrRuns({
      currentRunId: 200,
      prNumber: 7587,
      headSha: "aaaa1111",
      baseSha: "bbbb2222",
      runs: [older],
    });
    assert.equal(result.duplicate, true);
    assert.equal(result.duplicateOfRunId, older.id);
  }
});

test("classifyPrRuns NEVER marks duplicate when older same-SHA runs failed, cancelled, timed out, or skipped", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "neutral"]) {
    const result = classifyPrRuns({
      currentRunId: 200,
      prNumber: 7587,
      headSha: "aaaa1111",
      baseSha: "bbbb2222",
      runs: [makeRun({ id: 150, status: "completed", conclusion })],
    });
    assert.equal(result.duplicate, false, `conclusion=${conclusion} must not dedupe`);
    assert.deepEqual(result.supersededRunIds, []);
  }
});

test("classifyPrRuns ignores newer runs (id >= currentRunId) so Run 1 is never skipped by Run 2", () => {
  const result = classifyPrRuns({
    currentRunId: 100,
    prNumber: 7587,
    headSha: "aaaa1111",
    baseSha: "bbbb2222",
    runs: [makeRun({ id: 100, status: "in_progress" }), makeRun({ id: 105, status: "queued" })],
  });

  assert.equal(result.duplicate, false);
  assert.deepEqual(result.supersededRunIds, []);
});

test("classifyPrRuns schedules cancellation for older active runs with different head_sha OR different base_sha on the same PR", () => {
  const result = classifyPrRuns({
    currentRunId: 300,
    prNumber: 7587,
    headSha: "head-new",
    baseSha: "base-new",
    runs: [
      makeRun({ id: 250, status: "in_progress", headSha: "head-old", baseSha: "base-new" }),
      makeRun({ id: 240, status: "queued", headSha: "head-new", baseSha: "base-old" }),
      makeRun({
        id: 230,
        status: "completed",
        conclusion: "success",
        headSha: "head-old",
        baseSha: "base-old",
      }),
      makeRun({
        id: 220,
        status: "in_progress",
        headSha: "head-old",
        baseSha: "base-old",
        prNumber: 9999,
      }),
    ],
  });

  assert.equal(result.duplicate, false);
  assert.deepEqual(result.supersededRunIds, [250, 240]);
});

test("classifyPrRuns handles fork PR runs with empty pull_requests safely (dedupes same SHA, never cancels other PRs)", () => {
  const dedupeResult = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: "fork-sha-1",
    baseSha: "base-1",
    runs: [
      makeRun({
        id: 150,
        status: "in_progress",
        headSha: "fork-sha-1",
        includePullRequests: false,
      }),
    ],
  });
  assert.equal(dedupeResult.duplicate, true);
  assert.equal(dedupeResult.duplicateOfRunId, 150);

  const otherShaResult = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: "fork-sha-2",
    baseSha: "base-1",
    runs: [
      makeRun({
        id: 150,
        status: "in_progress",
        headSha: "other-fork-sha",
        includePullRequests: false,
      }),
    ],
  });
  assert.equal(otherShaResult.duplicate, false);
  assert.deepEqual(otherShaResult.supersededRunIds, []);
});

test("evaluatePrRunGate immediately returns duplicate=false for non-PR events, labeled action, and manual reruns", async () => {
  const { fetchImpl, calls } = createMockFetch([]);

  for (const overrides of [
    { eventName: "push" },
    { eventName: "schedule" },
    { eventName: "workflow_dispatch" },
    { eventName: "pull_request", eventAction: "labeled" },
    { eventName: "pull_request", runAttempt: 2 },
  ]) {
    const result = await evaluatePrRunGate({
      repo: "vercel/eve",
      workflowFile: "ci.yml",
      runId: 200,
      prNumber: 7587,
      headSha: "aaaa1111",
      baseSha: "bbbb2222",
      token: "tok",
      fetchImpl,
      log: silentLog,
      ...overrides,
    });
    assert.equal(result.duplicate, false);
  }

  assert.equal(calls.length, 0);
});

test("evaluatePrRunGate cancels superseded runs, handles HTTP 409 and 403 gracefully, and paginates", async () => {
  const { fetchImpl, calls } = createMockFetch([
    {
      status: 200,
      body: {
        workflow_runs: [
          makeRun({ id: 299, status: "in_progress", headSha: "old-1" }),
          makeRun({ id: 298, status: "queued", headSha: "old-2" }),
        ],
      },
    },
    {
      status: 200,
      body: {
        workflow_runs: [makeRun({ id: 297, status: "in_progress", headSha: "old-3" })],
      },
    },
    { status: 202 },
    { status: 409 },
    { status: 403 },
  ]);

  const result = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 300,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: "new-sha",
    baseSha: "base-sha",
    headBranch: "feat/stack-1",
    token: "tok",
    perPage: 2,
    maxPages: 3,
    fetchImpl,
    log: silentLog,
  });

  assert.equal(result.duplicate, false);
  assert.equal(result.reason, "proceed");
  assert.deepEqual(result.cancelledRunIds, [299]);
  assert.equal(calls.length, 5);
  assert.match(calls[0].url, /branch=feat%2Fstack-1/u);
  assert.equal(calls[2].method, "POST");
  assert.match(calls[2].url, /\/actions\/runs\/299\/cancel$/u);
  assert.match(calls[3].url, /\/actions\/runs\/298\/cancel$/u);
  assert.match(calls[4].url, /\/actions\/runs\/297\/cancel$/u);
});

test("evaluatePrRunGate fails open on HTTP errors, network failures, or missing parameters", async () => {
  const httpErr = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 300,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: "new-sha",
    token: "tok",
    fetchImpl: createMockFetch([{ status: 503 }]).fetchImpl,
    log: silentLog,
  });
  assert.equal(httpErr.duplicate, false);
  assert.equal(httpErr.reason, "api-error:503");

  const netErr = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 300,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: "new-sha",
    token: "tok",
    fetchImpl: createMockFetch([new Error("ECONNRESET")]).fetchImpl,
    log: silentLog,
  });
  assert.equal(netErr.duplicate, false);
  assert.equal(netErr.reason, "api-exception");

  const missingToken = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 300,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: "new-sha",
    token: "",
    fetchImpl: createMockFetch([]).fetchImpl,
    log: silentLog,
  });
  assert.equal(missingToken.duplicate, false);
  assert.equal(missingToken.reason, "missing-params");
});

test("runFromEnv writes duplicate output to GITHUB_OUTPUT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-run-gate-"));
  const outputPath = join(dir, "github-output");
  try {
    const { fetchImpl } = createMockFetch([
      {
        status: 200,
        body: {
          workflow_runs: [makeRun({ id: 100, status: "in_progress" })],
        },
      },
    ]);

    const result = await runFromEnv(
      {
        GITHUB_REPOSITORY: "vercel/eve",
        WORKFLOW_FILE: "ci.yml",
        GITHUB_RUN_ID: "200",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_EVENT_NAME: "pull_request",
        PR_NUMBER: "7587",
        HEAD_SHA: "aaaa1111",
        BASE_SHA: "bbbb2222",
        GH_TOKEN: "tok",
        GITHUB_OUTPUT: outputPath,
      },
      { fetchImpl, log: silentLog },
    );

    assert.equal(result.duplicate, true);
    assert.equal(readFileSync(outputPath, "utf8"), "duplicate=true\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
