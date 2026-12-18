import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  classifyPrRuns,
  evaluatePrRunGate,
  isVerifiedCanonicalSuccess,
  runFromEnv,
  waitForCanonicalRun,
} from "./pr-run-gate.mjs";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_1 = "1".repeat(40);
const BASE_2 = "2".repeat(40);

const silentLog = {
  info() {},
  warn() {},
};

const canonicalJobs = [
  {
    name: "gate / decide",
    conclusion: "success",
    steps: [{ name: "Mark canonical run", conclusion: "success" }],
  },
  { name: "test-scenario (1/3)", conclusion: "success", steps: [] },
];

const duplicateMirrorJobs = [
  {
    name: "gate / decide",
    conclusion: "success",
    steps: [{ name: "Mark canonical run", conclusion: "skipped" }],
  },
  { name: "test-scenario (1/3)", conclusion: "skipped", steps: [] },
  { name: "test-scenario", conclusion: "success", steps: [] },
];

function makeRun({
  id,
  status = "in_progress",
  conclusion = null,
  event = "pull_request",
  headSha = HEAD_A,
  baseSha = BASE_1,
  prNumber = 7587,
  title = "ci: test title",
  displayTitle,
  livePrHeadSha = HEAD_B,
  livePrBaseSha = BASE_2,
  includePullRequests = true,
  includeRunNameTag = true,
}) {
  const computedTitle =
    displayTitle ??
    (includeRunNameTag && baseSha ? `PR #${prNumber} [base:${baseSha}] ${title}` : title);
  return {
    id,
    status,
    conclusion,
    event,
    head_sha: headSha,
    display_title: computedTitle,
    pull_requests: includePullRequests
      ? [
          {
            number: prNumber,
            head: { sha: livePrHeadSha },
            base: { sha: livePrBaseSha },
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

test("classifyPrRuns picks oldest active or succeeded candidate for exact (head_sha, base_sha)", () => {
  for (const olderRuns of [
    [makeRun({ id: 200, status: "in_progress" }), makeRun({ id: 150, status: "in_progress" })],
    [makeRun({ id: 160, status: "in_progress" }), makeRun({ id: 150, status: "queued" })],
    [makeRun({ id: 151, status: "completed", conclusion: "success" })],
  ]) {
    const result = classifyPrRuns({
      currentRunId: 200,
      prNumber: 7587,
      headSha: HEAD_A,
      baseSha: BASE_1,
      runs: olderRuns,
    });
    assert.ok(result.candidates.length >= 1);
    assert.equal(
      result.candidates[0].id,
      Math.min(...olderRuns.filter((r) => r.id < 200).map((r) => r.id)),
    );
    assert.deepEqual(result.supersededRunIds, []);
  }
});

test("classifyPrRuns uses immutable run.head_sha and display_title base instead of live pull_requests[] SHAs", () => {
  const newPushResult = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: HEAD_B,
    baseSha: BASE_2,
    runs: [
      makeRun({
        id: 150,
        status: "in_progress",
        headSha: HEAD_A,
        baseSha: BASE_2,
        livePrHeadSha: HEAD_B,
        livePrBaseSha: BASE_2,
      }),
      makeRun({
        id: 140,
        status: "completed",
        conclusion: "success",
        headSha: HEAD_A,
        baseSha: BASE_2,
        livePrHeadSha: HEAD_B,
        livePrBaseSha: BASE_2,
      }),
    ],
  });
  assert.deepEqual(newPushResult.candidates, []);
  assert.deepEqual(newPushResult.supersededRunIds, [150]);

  const baseAdvancedResult = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_2,
    runs: [
      makeRun({
        id: 150,
        status: "in_progress",
        headSha: HEAD_A,
        baseSha: BASE_1,
        livePrHeadSha: HEAD_A,
        livePrBaseSha: BASE_2,
      }),
    ],
  });
  assert.deepEqual(baseAdvancedResult.candidates, []);
  assert.deepEqual(baseAdvancedResult.supersededRunIds, [150]);
});

test("classifyPrRuns never dedupes runs with unknown base SHA, failed conclusions, spoofed titles, or id >= currentRunId", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "neutral"]) {
    const res = classifyPrRuns({
      currentRunId: 200,
      prNumber: 7587,
      headSha: HEAD_A,
      baseSha: BASE_1,
      runs: [makeRun({ id: 150, status: "completed", conclusion })],
    });
    assert.deepEqual(res.candidates, [], `conclusion=${conclusion} must not dedupe`);
  }

  const legacyUnknownBase = classifyPrRuns({
    currentRunId: 200,
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    runs: [makeRun({ id: 150, status: "in_progress", includeRunNameTag: false })],
  });
  assert.deepEqual(legacyUnknownBase.candidates, []);
  assert.deepEqual(legacyUnknownBase.supersededRunIds, [150]);

  const spoofedAndNewer = classifyPrRuns({
    currentRunId: 100,
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    runs: [
      makeRun({ id: 100, status: "in_progress" }),
      makeRun({ id: 105, status: "queued" }),
      makeRun({
        id: 90,
        status: "in_progress",
        prNumber: 9999,
        displayTitle: `PR #9999 [base:${BASE_2}] PR #7587 [base:${BASE_1}] spoof`,
        includePullRequests: false,
      }),
    ],
  });
  assert.deepEqual(spoofedAndNewer.candidates, []);
  assert.deepEqual(spoofedAndNewer.supersededRunIds, []);
});

test("classifyPrRuns matches fork PR runs via anchored run-name even when pull_requests is empty", () => {
  const result = classifyPrRuns({
    currentRunId: 300,
    prNumber: 7587,
    headSha: HEAD_B,
    baseSha: BASE_1,
    runs: [
      makeRun({
        id: 250,
        status: "in_progress",
        headSha: HEAD_A,
        baseSha: BASE_1,
        includePullRequests: false,
      }),
      makeRun({
        id: 240,
        status: "in_progress",
        headSha: HEAD_A,
        baseSha: BASE_1,
        prNumber: 9999,
        includePullRequests: false,
      }),
    ],
  });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.supersededRunIds, [250]);
});

test("isVerifiedCanonicalSuccess accepts canonical runs and rejects duplicate mirrors or skipped-only runs", () => {
  assert.equal(isVerifiedCanonicalSuccess(canonicalJobs), true);
  assert.equal(isVerifiedCanonicalSuccess(duplicateMirrorJobs), false);
  assert.equal(
    isVerifiedCanonicalSuccess([
      { name: "gate / decide", conclusion: "success", steps: [] },
      { name: "test-scenario (1/3)", conclusion: "skipped", steps: [] },
    ]),
    false,
  );
  assert.equal(
    isVerifiedCanonicalSuccess([{ name: "analyze", conclusion: "success", steps: [] }]),
    false,
  );
  assert.equal(isVerifiedCanonicalSuccess([]), false);
});

test("classifyPrRuns ignores [labeled] runs so they neither dedupe nor get cancelled", () => {
  const result = classifyPrRuns({
    currentRunId: 300,
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    runs: [
      makeRun({
        id: 250,
        status: "in_progress",
        displayTitle: "PR #7587 [labeled] ci: test title",
      }),
    ],
  });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.supersededRunIds, []);
});

test("evaluatePrRunGate distinguishes active duplicates, active mirrors, verified completed duplicates, and unverified runs", async () => {
  const activeRes = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 200,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    token: "tok",
    fetchImpl: createMockFetch([
      { status: 200, body: { workflow_runs: [makeRun({ id: 150, status: "in_progress" })] } },
      {
        status: 200,
        body: { jobs: [{ name: "gate / decide", status: "in_progress", steps: [] }] },
      },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(activeRes, {
    duplicate: true,
    duplicateOfRunId: 150,
    canonicalVerified: false,
  });

  const activeMirrorSkippedRes = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 300,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    token: "tok",
    fetchImpl: createMockFetch([
      {
        status: 200,
        body: {
          workflow_runs: [
            makeRun({ id: 200, status: "in_progress" }),
            makeRun({ id: 100, status: "completed", conclusion: "failure" }),
          ],
        },
      },
      { status: 200, body: { jobs: duplicateMirrorJobs } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(activeMirrorSkippedRes, {
    duplicate: false,
    duplicateOfRunId: null,
    canonicalVerified: false,
  });

  const verifiedRes = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 200,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    token: "tok",
    fetchImpl: createMockFetch([
      {
        status: 200,
        body: { workflow_runs: [makeRun({ id: 150, status: "completed", conclusion: "success" })] },
      },
      { status: 200, body: { jobs: canonicalJobs } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(verifiedRes, {
    duplicate: true,
    duplicateOfRunId: 150,
    canonicalVerified: true,
  });

  const skippedOnlyRes = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "ci.yml",
    runId: 200,
    eventName: "pull_request",
    prNumber: 7587,
    headSha: HEAD_A,
    baseSha: BASE_1,
    token: "tok",
    fetchImpl: createMockFetch([
      {
        status: 200,
        body: { workflow_runs: [makeRun({ id: 150, status: "completed", conclusion: "success" })] },
      },
      { status: 200, body: { jobs: duplicateMirrorJobs } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(skippedOnlyRes, {
    duplicate: false,
    duplicateOfRunId: null,
    canonicalVerified: false,
  });
});

test("evaluatePrRunGate skips API calls on non-PR events, labeled action, and manual reruns", async () => {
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
      headSha: HEAD_A,
      baseSha: BASE_1,
      token: "tok",
      fetchImpl,
      log: silentLog,
      ...overrides,
    });
    assert.equal(result.duplicate, false);
  }
  assert.equal(calls.length, 0);
});

test("a push cancels only older review suites on a superseded head of the same PR", async () => {
  const review = { event: "pull_request_review", includeRunNameTag: false };
  const { fetchImpl, calls } = createMockFetch([
    {
      status: 200,
      body: {
        workflow_runs: [
          makeRun({ ...review, id: 299, headSha: HEAD_A, livePrHeadSha: HEAD_B }),
          makeRun({ ...review, id: 298, headSha: HEAD_B }),
          makeRun({ ...review, id: 297, prNumber: 42 }),
          makeRun({ ...review, id: 296, status: "completed", conclusion: "success" }),
          makeRun({ ...review, id: 301 }),
          makeRun({ id: 295, event: "workflow_dispatch" }),
        ],
      },
    },
    { status: 202 },
  ]);
  const result = await evaluatePrRunGate({
    repo: "vercel/eve",
    workflowFile: "e2e-local.yml",
    runId: 300,
    eventName: "pull_request",
    eventAction: "synchronize",
    prNumber: 7587,
    headSha: HEAD_B,
    baseSha: BASE_1,
    headBranch: "bot/fix",
    token: "tok",
    fetchImpl,
    log: silentLog,
  });
  assert.equal(result.duplicate, false);
  assert.equal(new URL(calls[0].url).searchParams.has("event"), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "POST");
  assert.match(calls[1].url, /\/actions\/runs\/299\/cancel$/u);
});

test("evaluatePrRunGate cancels superseded runs, handles HTTP 409/403 gracefully, paginates, and fails open on errors", async () => {
  const { fetchImpl, calls } = createMockFetch([
    {
      status: 200,
      body: {
        workflow_runs: [
          makeRun({ id: 299, status: "in_progress", headSha: HEAD_A, baseSha: BASE_1 }),
          makeRun({ id: 298, status: "queued", headSha: HEAD_A, baseSha: BASE_1 }),
        ],
      },
    },
    {
      status: 200,
      body: {
        workflow_runs: [
          makeRun({ id: 297, status: "in_progress", headSha: HEAD_A, baseSha: BASE_1 }),
        ],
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
    headSha: HEAD_B,
    baseSha: BASE_1,
    headBranch: "feat/stack-1",
    token: "tok",
    perPage: 2,
    fetchImpl,
    log: silentLog,
  });

  assert.equal(result.duplicate, false);
  assert.equal(calls.length, 5);
  assert.match(calls[0].url, /branch=feat%2Fstack-1/u);
  assert.equal(calls[2].method, "POST");
  assert.match(calls[2].url, /\/actions\/runs\/299\/cancel$/u);
  assert.match(calls[3].url, /\/actions\/runs\/298\/cancel$/u);
  assert.match(calls[4].url, /\/actions\/runs\/297\/cancel$/u);

  for (const bad of [
    { fetchImpl: createMockFetch([{ status: 503 }]).fetchImpl },
    { fetchImpl: createMockFetch([new Error("ECONNRESET")]).fetchImpl },
    { repo: "not/a/valid/repo", fetchImpl: createMockFetch([]).fetchImpl },
    { token: "", fetchImpl: createMockFetch([]).fetchImpl },
  ]) {
    const errRes = await evaluatePrRunGate({
      repo: "vercel/eve",
      workflowFile: "ci.yml",
      runId: 300,
      eventName: "pull_request",
      prNumber: 7587,
      headSha: HEAD_B,
      baseSha: BASE_1,
      token: "tok",
      log: silentLog,
      ...bad,
    });
    assert.equal(errRes.duplicate, false);
  }
});

test("waitForCanonicalRun polls until completion and propagates verified success, failure, cancellation, or timeout", async () => {
  const noSleep = async () => {};

  const passed = await waitForCanonicalRun({
    repo: "vercel/eve",
    canonicalRunId: 150,
    token: "tok",
    pollIntervalMs: 1,
    maxWaitMs: 10_000,
    sleepImpl: noSleep,
    fetchImpl: createMockFetch([
      { status: 200, body: { status: "waiting", conclusion: null } },
      { status: 503 },
      { status: 200, body: { status: "completed", conclusion: "success" } },
      { status: 200, body: { jobs: canonicalJobs } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(passed, { passed: true });

  for (const conclusion of ["failure", "cancelled", "timed_out"]) {
    const failed = await waitForCanonicalRun({
      repo: "vercel/eve",
      canonicalRunId: 150,
      token: "tok",
      pollIntervalMs: 1,
      sleepImpl: noSleep,
      fetchImpl: createMockFetch([{ status: 200, body: { status: "completed", conclusion } }])
        .fetchImpl,
      log: silentLog,
    });
    assert.deepEqual(failed, { passed: false });
  }

  const unverified = await waitForCanonicalRun({
    repo: "vercel/eve",
    canonicalRunId: 150,
    token: "tok",
    pollIntervalMs: 1,
    sleepImpl: noSleep,
    fetchImpl: createMockFetch([
      { status: 200, body: { status: "completed", conclusion: "success" } },
      { status: 200, body: { jobs: duplicateMirrorJobs } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(unverified, { passed: false });

  let now = 0;
  const timedOut = await waitForCanonicalRun({
    repo: "vercel/eve",
    canonicalRunId: 150,
    token: "tok",
    pollIntervalMs: 1,
    maxWaitMs: 10,
    nowImpl: () => now,
    sleepImpl: async () => {
      now += 20;
    },
    fetchImpl: createMockFetch([
      { status: 200, body: { status: "in_progress", conclusion: null } },
      { status: 200, body: { status: "in_progress", conclusion: null } },
    ]).fetchImpl,
    log: silentLog,
  });
  assert.deepEqual(timedOut, { passed: false });
});

test("runFromEnv handles decide outputs and GATE_MODE=wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-run-gate-"));
  const outputPath = join(dir, "github-output");
  try {
    const decideResult = await runFromEnv(
      {
        GITHUB_REPOSITORY: "vercel/eve",
        WORKFLOW_FILE: "ci.yml",
        GITHUB_RUN_ID: "200",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_EVENT_NAME: "pull_request",
        PR_NUMBER: "7587",
        HEAD_SHA: HEAD_A,
        BASE_SHA: BASE_1,
        GH_TOKEN: "tok",
        GITHUB_OUTPUT: outputPath,
      },
      {
        fetchImpl: createMockFetch([
          { status: 200, body: { workflow_runs: [makeRun({ id: 100, status: "in_progress" })] } },
          { status: 200, body: { jobs: canonicalJobs } },
        ]).fetchImpl,
        log: silentLog,
      },
    );

    assert.equal(decideResult.duplicate, true);
    assert.equal(
      readFileSync(outputPath, "utf8"),
      "duplicate=true\nduplicate_of=100\ncanonical_verified=false\n",
    );

    const waitResult = await runFromEnv(
      {
        GATE_MODE: "wait",
        GITHUB_REPOSITORY: "vercel/eve",
        CANONICAL_RUN_ID: "100",
        GH_TOKEN: "tok",
      },
      {
        fetchImpl: createMockFetch([
          { status: 200, body: { status: "completed", conclusion: "failure" } },
        ]).fetchImpl,
        log: silentLog,
      },
    );
    assert.deepEqual(waitResult, { passed: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isVerifiedCanonicalSuccess does not count routing or label cleanup as test work", () => {
  const approvalOnly = [
    {
      name: "gate / decide",
      conclusion: "success",
      steps: [{ name: "Mark canonical run", conclusion: "success" }],
    },
    { name: "route / Check reviewed revision", conclusion: "success", steps: [] },
    { name: "clear-acknowledgement", conclusion: "success", steps: [] },
  ];
  assert.equal(isVerifiedCanonicalSuccess(approvalOnly), false);
});
