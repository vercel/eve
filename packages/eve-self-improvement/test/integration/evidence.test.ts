import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describeFinding,
  isFindingCooledDown,
  overview,
  rankFindings,
  summarizeUsage,
} from "../../extension/lib/analyze.js";
import { compareMetrics } from "../../extension/lib/gates.js";
import { readAgentRuns, minimizeRun, sourceCursor } from "../../extension/lib/agent-runs.js";
import {
  configSchema,
  checkPath,
  hmacSecret,
  namespace,
  owned,
  rememberGeneratedSecret,
  permitted,
} from "../../extension/lib/config.js";
import { pseudonym, fingerprint } from "../../extension/lib/observe.js";
import { authorizeCycle, windowSeconds } from "../../extension/lib/controller.js";
import { config, cohort, experiment, observation, evidence, requestFixture } from "./fixtures.js";

test("quality gains can justify higher spend; savings alone cannot qualify", () => {
  assert.equal(
    compareMetrics(cohort(), cohort({ quality: 0.9, costPerSessionUsd: 0.05 }), "quality").status,
    "passed",
  );
  assert.equal(
    compareMetrics(cohort(), cohort({ costPerSessionUsd: 0.001 }), "costPerSessionUsd").status,
    "failed",
  );
  assert.equal(
    compareMetrics(cohort(), cohort({ quality: 0.79, p95LatencyMs: 700 }), "p95LatencyMs").status,
    "failed",
  );
  assert.equal(
    compareMetrics(cohort(), cohort({ quality: 0.9, p95LatencyMs: 1051 }), "quality").status,
    "failed",
  );
  assert.equal(
    compareMetrics(cohort(), cohort({ quality: 0.9, p95LatencyMs: 1050 }), "quality").status,
    "passed",
  );
});
test("missing samples and zero baselines never become passing population evidence", () => {
  assert.equal(
    compareMetrics(cohort({ sampleSize: 19 }), cohort({ quality: 0.9 }), "quality").status,
    "unavailable",
  );
  assert.equal(
    compareMetrics(cohort({ failureRate: 0 }), cohort({ failureRate: 0 }), "failureRate").status,
    "failed",
  );
});
test("correctness outranks latency; corrections count distinct turns and principals", () => {
  const calls = [0, 1, 2, 3, 4].map((i) => observation(i, { durationMs: 30000 }));
  const feedback = [0, 1, 2].map((i) =>
    observation(10 + i, {
      kind: "feedback",
      turn: `turn-${i}`,
      session: `session-${i}`,
      feedback: "correction",
      confidence: 0.9,
    }),
  );
  const result = rankFindings(
    evidence([...calls, ...feedback, { ...feedback[0], id: "duplicate-feedback" }]),
  );
  assert.equal(result[0].metric, "correction");
  assert.equal(result[0].count, 3);
  assert.ok(!result.some((f) => f.metric === "latency"));
  assert.ok(
    !rankFindings(
      evidence([...calls, ...feedback.map((f) => ({ ...f, principal: "one-person" }))]),
    ).some((f) => f.metric === "correction"),
  );
});
test("open/waiting sessions and session lifetime do not create latency/failure findings", () => {
  const raw = {
    id: "session",
    status: "waiting",
    createdAt: "2026-11-12T00:00:00Z",
    durationMs: 999999999,
    turns: 8,
    title: "PRIVATE",
    prompt: "PRIVATE",
    usage: { costUsd: 0.02 },
  };
  const run = minimizeRun(raw)!;
  const data = evidence();
  data.runs = [run, { ...run, id: "second" }];
  assert.deepEqual(rankFindings(data), []);
  assert.ok(!JSON.stringify(run).includes("PRIVATE"));
  assert.ok(!("durationMs" in run));
  assert.equal(summarizeUsage(data).reportedCostUsd, 0.04);
});
test("incomplete metadata cannot create a recommendation or fake missing pricing", () => {
  const data = evidence([
    observation(1, { outcome: "failed" }),
    observation(2, { outcome: "failed" }),
  ]);
  data.complete = false;
  assert.deepEqual(rankFindings(data), []);
  assert.equal(summarizeUsage(data).reportedCostUsd, null);
});
test("repeat fingerprints are scoped to a turn, not repeated work across sessions", () => {
  assert.ok(
    !rankFindings(evidence([0, 1, 2].map((i) => observation(i, { fingerprint: "same" })))).some(
      (f) => f.metric === "redundancy",
    ),
  );
  assert.ok(
    rankFindings(
      evidence(
        [0, 1, 2].map((i) => observation(i, { session: "one", turn: "one", fingerprint: "same" })),
      ),
    ).some((f) => f.metric === "redundancy"),
  );
});
test("merged Agent Runs pagination continues an empty page with a stable absolute window", async () => {
  const urls: URL[] = [];
  const fetcher = requestFixture((url) => {
    urls.push(url);
    return Response.json(
      urls.length === 1
        ? {
            runs: [],
            meta: { dataConfidence: "real" },
            pageInfo: {
              hasMore: true,
              nextOffsets: {
                otel: 100,
                workflow: 0,
                otelRange: { from: 100, to: 200 },
                otelCursor: "opaque_cursor",
              },
            },
          }
        : {
            runs: [{ id: "real", status: "waiting", createdAt: 150, title: "PRIVATE" }],
            meta: { dataConfidence: "real" },
            pageInfo: { hasMore: false },
          },
    );
  });
  const result = await readAgentRuns(config(), { from: 100, to: 200 }, fetcher);
  assert.equal(result.complete, true);
  assert.equal(result.runs.length, 1);
  assert.equal(urls[1].searchParams.get("cursor"), "2s.0.2s.5k.opaque_cursor");
  for (const url of urls) {
    assert.equal(url.searchParams.get("from"), "100");
    assert.equal(url.searchParams.get("to"), "200");
    assert.equal(url.searchParams.has("trace"), false);
    assert.equal(url.searchParams.has("page"), false);
  }
});
test("Agent Runs pagination binds current API cursors to the provider's clamped range", async () => {
  const urls: URL[] = [];
  const fetcher = requestFixture((url) => {
    urls.push(url);
    return Response.json(
      urls.length === 1
        ? {
            runs: [],
            meta: { dataConfidence: "real" },
            pageInfo: {
              hasMore: true,
              nextCursor: "opaque_cursor",
              nextOffsets: {
                otelRange: { from: 120000, to: 200000 },
                otelCursor: "opaque_cursor",
              },
            },
          }
        : {
            runs: [{ id: "next-page", status: "failed", createdAt: 150 }],
            meta: { dataConfidence: "real" },
            pageInfo: { hasMore: false },
          },
    );
  });
  const result = await readAgentRuns(config(), { from: 100, to: 200 }, fetcher);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.runs.map((run) => run.id),
    ["next-page"],
  );
  assert.equal(urls[1].searchParams.get("cursor"), "2klc.4abk.opaque_cursor");
  assert.equal(urls[1].searchParams.get("from"), "100");
  assert.equal(urls[1].searchParams.get("to"), "200");
});
test("missing/repeated continuations, fake source confidence and provider errors remain unavailable", async () => {
  for (const value of [
    { runs: [], meta: { dataConfidence: "real" }, pageInfo: { hasMore: true } },
    { runs: [], meta: { dataConfidence: "synthetic" }, pageInfo: { hasMore: false } },
    {
      runs: [],
      meta: { dataConfidence: "real" },
      pageInfo: { hasMore: true, nextOffsets: { otelCursor: "unbound" } },
    },
    {
      runs: [],
      meta: { dataConfidence: "real" },
      pageInfo: {
        hasMore: true,
        nextOffsets: { otelRange: { from: 200, to: 100 }, otelCursor: "reversed" },
      },
    },
  ])
    assert.equal(
      (
        await readAgentRuns(
          config(),
          { from: 100, to: 200 },
          requestFixture(() => Response.json(value)),
        )
      ).complete,
      false,
    );
  const repeated = await readAgentRuns(
    config(),
    { from: 100, to: 200 },
    requestFixture(() =>
      Response.json({
        runs: [],
        meta: { dataConfidence: "real" },
        pageInfo: { hasMore: true, nextOffsets: { otel: 0, workflow: 0 } },
      }),
    ),
  );
  assert.ok(repeated.reasons.some((reason) => reason.includes("repeated")));
  const denied = await readAgentRuns(
    config(),
    { from: 100, to: 200 },
    requestFixture(() => new Response("PRIVATE CREDENTIAL", { status: 403 })),
  );
  assert.ok(!JSON.stringify(denied).includes("PRIVATE CREDENTIAL"));
  assert.equal(denied.complete, false);
  assert.equal(sourceCursor({ otel: 10001, workflow: 0 }), undefined);
  assert.equal(sourceCursor({ otel: 0, workflow: 0, otelCursor: "unbound" }), undefined);
});
test("only a root session calling the cycle tool can start a cycle", async () => {
  const owner = { authenticator: "basic", principalType: "user", principalId: "owner" };
  const ctx: any = {
    toolName: "self-improvement__cycle",
    session: { id: "fixture", auth: { current: owner, initiator: owner } },
    conversation: { space: { type: "direct", visibility: "private" } },
  };
  await assert.rejects(
    authorizeCycle({ ...ctx, session: { ...ctx.session, parent: { rootSessionId: "other" } } }),
    /a caller the host authorizes/,
  );
  await assert.rejects(
    authorizeCycle({ ...ctx, toolName: "self-improvement__status" }),
    /a caller the host authorizes/,
  );
});
test("without an owner or authorize callback nobody can start a cycle, and windows stay within retention", async () => {
  const c = config({ owner: undefined });
  const person = { authenticator: "basic", principalId: "owner", principalType: "user" };
  assert.equal(owned(c, person), false);
  assert.equal(
    await permitted(
      c,
      {
        session: { auth: { current: person, initiator: person } as never },
        conversation: { space: { type: "direct", visibility: "private" } } as never,
      },
      "cycle",
    ),
    false,
  );
  assert.equal(windowSeconds(config()), 24 * 3600);
  assert.equal(windowSeconds(config(), 168), 168 * 3600);
  assert.throws(
    () => windowSeconds(config({ privacy: { retentionDays: 2 } }), 49),
    /between 1 and 48 hours/,
  );
  assert.throws(() => windowSeconds(config(), 1.5), /whole-hour window/);
});
test("owner and instance boundaries are explicit; risky paths and incomplete shipping configuration fail", () => {
  const c = config();
  assert.equal(owned(c, { authenticator: "basic", principalId: "owner" }), true);
  assert.equal(owned(c, { authenticator: "slack", principalId: "owner" }), false);
  assert.notEqual(namespace(c), namespace(config({ instance: "other" })));
  for (const path of [
    "../secret",
    "/secret",
    "agent/../../secret",
    ".env.local",
    ".git/config",
    ".github/workflows/ci.yml",
  ])
    assert.throws(() => checkPath(c, path));
  assert.doesNotThrow(() => checkPath(c, "agent/tools/search.ts"));
  assert.equal(
    configSchema.safeParse({ ...c, policy: { mode: "ship", requiredChecks: ["CI"] } }).success,
    false,
  );
});
test("HMAC pseudonyms are stable per key without raw identifiers/arguments", () => {
  const c = config(),
    other = config({
      privacy: { hmacSecret: () => "a-different-secret-with-at-least-32-characters" },
    });
  assert.equal(pseudonym(c, "user@example.com"), pseudonym(c, "user@example.com"));
  assert.notEqual(pseudonym(c, "user@example.com"), pseudonym(other, "user@example.com"));
  const key = fingerprint(c, { password: "fixture-private" });
  assert.ok(key && !key.includes("fixture-private"));
  assert.equal(
    fingerprint(c, { args: { a: 1, b: [2, 3] } }),
    fingerprint(c, { args: { b: [2, 3], a: 1 } }),
  );
  assert.notEqual(fingerprint(c, [1, 2]), fingerprint(c, [2, 1]));
  assert.equal(fingerprint(c, { args: undefined }), undefined);
});

test("Agent Runs pagination reads past 25 pages by default for high-traffic windows", async () => {
  let calls = 0;
  const fetcher = requestFixture(() => {
    calls++;
    return Response.json({
      runs: [{ id: `run-${calls}`, status: "completed", createdAt: 150 }],
      meta: { dataConfidence: "real" },
      pageInfo:
        calls < 30
          ? {
              hasMore: true,
              nextOffsets: { otel: calls * 100, workflow: 0 },
            }
          : { hasMore: false },
    });
  });
  const result = await readAgentRuns(config(), { from: 100, to: 200 }, fetcher);
  assert.equal(calls, 30);
  assert.equal(result.complete, true);
  assert.equal(result.runs.length, 30);
});

test("partial observation windows still rank concrete failures and corrections without latency or redundancy", () => {
  const partial = evidence(
    [0, 1, 2, 3, 4].map((i) =>
      observation(i, {
        session: "one",
        turn: "one",
        durationMs: 30000,
        fingerprint: "same",
        outcome: i < 2 ? "failed" : "completed",
      }),
    ),
  );
  partial.observationsComplete = false;
  const ranked = rankFindings(partial);
  assert.deepEqual(
    ranked.map((f) => f.metric),
    ["failure"],
  );
});

test("explicit failure feedback counts alongside corrections in rankFindings", () => {
  const samples = [
    observation(1, { session: "s1", turn: "t1", principal: "p1", target: "search" }),
    observation(2, { session: "s2", turn: "t2", principal: "p2", target: "search" }),
    observation(3, { session: "s3", turn: "t3", principal: "p1", target: "search" }),
    observation(4, {
      session: "s1",
      turn: "t1",
      principal: "p1",
      kind: "feedback",
      target: "search",
      feedback: "failure",
      confidence: 0.9,
    }),
    observation(5, {
      session: "s2",
      turn: "t2",
      principal: "p2",
      kind: "feedback",
      target: "search",
      feedback: "failure",
      confidence: 0.9,
    }),
    observation(6, {
      session: "s3",
      turn: "t3",
      principal: "p1",
      kind: "feedback",
      target: "search",
      feedback: "correction",
      confidence: 0.9,
    }),
  ];
  const ranked = rankFindings(evidence(samples));
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].metric, "correction");
  assert.equal(ranked[0].count, 3);
  assert.equal(ranked[0].principals, 2);
});
test("a host key wins over the ledger's generated key, which is used when none is configured", () => {
  const generated = "g".repeat(64);
  const host = config();
  rememberGeneratedSecret(host, generated);
  assert.equal(hmacSecret(host), "fixture-hmac-secret-with-at-least-32-characters");
  const bare = config({ privacy: {}, instance: "generated" });
  const previous = process.env.EVE_SELF_IMPROVEMENT_HMAC_SECRET;
  delete process.env.EVE_SELF_IMPROVEMENT_HMAC_SECRET;
  try {
    assert.throws(() => hmacSecret(bare), /pseudonymization key is unavailable/);
    rememberGeneratedSecret(bare, generated);
    assert.equal(hmacSecret(bare), generated);
    assert.notEqual(pseudonym(bare, "basic:owner"), pseudonym(host, "basic:owner"));
  } finally {
    if (previous !== undefined) process.env.EVE_SELF_IMPROVEMENT_HMAC_SECRET = previous;
  }
});

test("delegated calls count, but the self-improvement subtree is excluded from ranking and breakdowns", () => {
  const own = { parent: "coordinator", root: "cycle-root" };
  const other = { parent: "chat", root: "chat-root" };
  const window = evidence([
    ...[0, 1, 2].map((i) => observation(i, { outcome: "failed", delegated: own, target: "bash" })),
    ...[3, 4].map((i) => observation(i, { outcome: "failed", delegated: other, target: "bash" })),
    observation(5, { target: "bash" }),
  ]);
  const excluded = new Set(["cycle-root"]);
  const [finding] = rankFindings(window, undefined, [], excluded);
  assert.equal(finding?.count, 2);
  assert.equal(finding?.samples, 3);
  const described = describeFinding(window, finding!, undefined, excluded);
  assert.deepEqual(described.delegated, { calls: 2, failures: 2 });
  assert.ok(!JSON.stringify(described).includes("session-"));
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(JSON.stringify(described)), "no per-call timestamps");
});

test("a declined or interrupted retry does not count as recovery", () => {
  const window = evidence([
    observation(0, { session: "s", turn: "t", at: 1, outcome: "failed", target: "deploy" }),
    observation(1, { session: "s", turn: "t", at: 2, outcome: "failed", target: "deploy" }),
    observation(2, { session: "s", turn: "t", at: 3, outcome: "rejected", target: "deploy" }),
    observation(3, { session: "s", turn: "t", at: 4, outcome: "interrupted", target: "deploy" }),
  ]);
  const [finding] = rankFindings(window);
  const described = describeFinding(window, finding!);
  assert.equal(described.recovery.recoveredInTurn, 0);
  assert.equal(described.recovery.unrecovered, 2);
});

test("partial windows cannot establish the next attempt or claim a recovery", () => {
  const calls = [0, 1, 2].map((i) =>
    observation(i, {
      at: i * 1000,
      session: "s",
      turn: "t",
      principal: "p",
      fingerprint: "same",
      outcome: i === 2 ? "completed" : "failed",
    }),
  );
  const [finding] = rankFindings(evidence(calls));
  for (const data of [
    { ...evidence(calls), observationsComplete: false },
    evidence([...calls, observation(8, { kind: "gap", count: 1 })]),
  ]) {
    const detail = describeFinding(data, finding);
    assert.equal(detail.recovery.available, false);
    assert.equal(detail.recovery.recoveredInTurn, 0);
  }
});

test("uncategorized failures are counted with their most common unknown error shapes", async () => {
  const { uncategorizedFailures } = await import("../../extension/lib/analyze.js");
  const failed = (id: string, attributes: Record<string, string | number | boolean> = {}) => ({
    id,
    at: 1,
    session: "s",
    turn: "t",
    principal: "p",
    kind: "tool" as const,
    target: "bash",
    outcome: "completed",
    degraded: true,
    attributes,
  });
  const result = uncategorizedFailures([
    failed("a", { errorShape: "aaa" }),
    failed("b", { errorShape: "aaa" }),
    failed("c", { errorCategory: "other", errorShape: "bbb" }),
    failed("d", { errorCategory: "not_found" }),
    { ...failed("e"), degraded: false },
    failed("f", { exitCode: 1, failure: "rg:other", errorTextMissing: true }),
    { ...failed("g"), error: { code: "ACCESS_DENIED" } },
    { ...failed("h", { status: "failed" }), target: "deploy" },
  ]);
  assert.deepEqual(result, {
    failures: 7,
    uncategorized: 5,
    withShape: 3,
    missingText: 1,
    unrecorded: 1,
    groups: [
      { target: "bash", shape: "aaa", count: 2 },
      { target: "bash", shape: "bbb", count: 1 },
      { target: "bash", exitCode: 1, signature: "rg:other", missingText: true, count: 1 },
      { target: "deploy", status: "failed", count: 1 },
    ],
    remaining: 0,
    shapes: [
      { shape: "aaa", count: 2 },
      { shape: "bbb", count: 1 },
    ],
  });
});

test("only recurring coverage gaps in complete windows compete with other findings", () => {
  const unknown = Array.from({ length: 5 }, (_, i) =>
    observation(i, {
      outcome: "failed",
      error: { code: i === 0 ? "unrecognized" : "CALL_FAILED" },
      attributes: { errorShape: "abc", ...(i === 1 && { errorCategory: "other" }) },
    }),
  );
  const known = Array.from({ length: 16 }, (_, i) =>
    observation(50 + i, { outcome: "failed", error: { code: "ACCESS_DENIED" } }),
  );
  const data = evidence([...unknown, ...known.slice(0, 15), observation(80)]);
  const [gap, failure] = rankFindings(data);
  assert.equal(gap.metric, "classification");
  assert.equal(gap.target, "search");
  assert.equal(gap.count, 5);
  assert.equal(gap.samples, 20);
  assert.equal(gap.principals, 2);
  assert.equal(failure.metric, "failure");
  assert.notEqual(gap.id, failure.id);
  assert.equal(describeFinding(data, gap).samples, 21);
  const other = unknown.map((o) => ({ ...o, target: "deploy" }));
  const multi = evidence([...data.observations, ...other]);
  const next = rankFindings(multi, undefined, [], new Set(), new Set([gap.id]));
  assert.equal(next[0].metric, "classification");
  assert.equal(next[0].target, "deploy");
  assert.equal(rankFindings(multi).filter((f) => f.metric === "classification").length, 1);
  for (const window of [
    evidence([...unknown, ...known]),
    evidence(unknown.map((o) => ({ ...o, session: "retry" }))),
    evidence(unknown.map((o, i) => ({ ...o, attributes: { errorShape: `different-${i}` } }))),
    evidence(
      unknown.map((o, i) => ({
        ...o,
        attributes: { ...o.attributes, failure: `different-${i}:other` },
      })),
    ),
    evidence(unknown.map((o) => ({ ...o, delegated: { root: "one", parent: "one" } }))),
    evidence(unknown.map((o) => ({ ...o, kind: "turn" as const }))),
    evidence([...unknown, observation(90, { kind: "gap", count: 1 })]),
    { ...data, observationsComplete: false },
  ])
    assert.ok(!rankFindings(window).some((f) => f.metric === "classification"));
  assert.ok(
    !rankFindings(data, undefined, [], new Set(["session-1"])).some(
      (f) => f.metric === "classification",
    ),
  );
});

test("unknown failure groups are bounded and account for the long tail", async () => {
  const { uncategorizedFailures } = await import("../../extension/lib/analyze.js");
  const failures = Array.from({ length: 12 }, (_, i) =>
    observation(i, { outcome: "failed", attributes: { errorShape: `shape-${i}` } }),
  );
  const result = uncategorizedFailures([
    ...failures,
    observation(12, { target: "deploy", outcome: "failed", attributes: { errorShape: "shape-0" } }),
  ]);
  assert.equal(result.groups.length, 8);
  assert.equal(result.remaining, 5);
  assert.equal(result.groups[0].count, 1, "different tools with the same shape stay separate");
  assert.equal(result.shapes[0].count, 2);
});

test("uncategorized failures skip the self-improvement agent's own sessions", async () => {
  const { uncategorizedFailures } = await import("../../extension/lib/analyze.js");
  const failed = (id: string, session: string) => ({
    id,
    at: 1,
    session,
    turn: "t",
    principal: "p",
    kind: "tool" as const,
    target: "bash",
    outcome: "failed",
    attributes: { errorShape: "aaa" },
  });
  const result = uncategorizedFailures(
    [failed("a", "s"), failed("b", "coordinator"), failed("c", "coordinator")],
    new Set(["coordinator"]),
  );
  assert.equal(result.failures, 1);
  assert.equal(result.uncategorized, 1);
});

test("failure signatures carry their spread, unrecovered count and prior-window failures", async () => {
  const { withObservedPrincipals } = await import("../../extension/lib/analyze.js");
  const failed = (id: number, signature: string, overrides = {}) =>
    observation(id, {
      target: "git__gh",
      outcome: "failed",
      attributes: { failure: signature },
      ...overrides,
    });
  const window = evidence([
    failed(0, "gh run view:not_found", { session: "a", turn: "t1" }),
    failed(1, "gh run view:not_found", {
      session: "b",
      turn: "t2",
      principal: "principal-1",
      fingerprint: "same",
    }),
    observation(2, {
      target: "git__gh",
      session: "b",
      turn: "t2",
      at: 2000,
      principal: "principal-1",
      fingerprint: "same",
    }),
    observation(4, { target: "git__gh", principal: "unaffected" }),
    failed(3, "gh api:rate_limit", { session: "c", turn: "t3" }),
  ]);
  const prior = evidence([
    observation(10, {
      target: "git__gh",
      outcome: "failed",
      attributes: {
        program: "gh",
        subcommand: "run view",
        errorCategory: "not_found",
        failure: "gh run view:other",
      },
    }),
    observation(11, { target: "git__gh" }),
  ]);
  const finding = {
    id: "f",
    target: "git__gh",
    metric: "failure" as const,
    count: 3,
    samples: 5,
    principals: 0,
    summary: "trace finding",
  };
  const described = describeFinding(window, finding, prior);
  assert.deepEqual(described.signatures, [
    {
      signature: "gh run view:not_found",
      failures: 2,
      sessions: 2,
      principals: 2,
      unrecovered: 1,
      baselineFailures: 1,
    },
    {
      signature: "gh api:rate_limit",
      failures: 1,
      sessions: 1,
      principals: 1,
      unrecovered: 1,
      baselineFailures: 0,
    },
  ]);
  assert.equal(described.principals, 3);
  assert.equal(withObservedPrincipals(finding, described).principals, 2);
  assert.equal(rankFindings(window).find((f) => f.metric === "failure")?.principals, 2);
  assert.equal(withObservedPrincipals({ ...finding, principals: 5 }, described).principals, 5);
});

test("learn a code association on prior roots and test it on fresh roots without counting an inferred cause", async () => {
  const { classifyCall } = await import("../../extension/lib/classify.js");
  const c = config();
  const sample = (id: number, status?: number, code = "PRIVATE_CODE", service = "catalog") => {
    const classified = classifyCall(c, {
      name: "lookup",
      outcome: "failed",
      delegated: false,
      output: { error: { code, message: `PRIVATE details ${id}`, ...(status && { status }) } },
    });
    const { failed, ...rest } = classified;
    assert.equal(failed, false);
    return observation(id, {
      ...rest,
      target: "lookup",
      outcome: "failed",
      attributes: { ...rest.attributes, service },
    });
  };
  const prior = {
    ...evidence([sample(1, 429), sample(2, 429), sample(3, 429)]),
    window: { from: -98, to: 1 },
  };
  const unknown = [10, 11, 12, 13, 14].map((i) => sample(i));
  const current = evidence([...unknown, sample(21, 429), sample(22, 429)]);
  const [gap] = rankFindings(current, prior);
  assert.equal(gap.metric, "classification");
  const details = describeFinding(current, gap, prior);
  assert.deepEqual(details.failureCase?.candidate, {
    category: "rate_limit",
    trainingRoots: 3,
    validationRoots: 2,
  });
  assert.equal(details.failureCase?.unknowns, 5);
  assert.deepEqual(details.failureCase?.probes, {
    example: { error: { code: "EXAMPLE_CODE" } },
    control: { error: { code: "OTHER_CODE" } },
  });
  assert.ok(!JSON.stringify([current, prior, details]).includes("PRIVATE"));
  assert.equal(details.signatures[0].signature, "lookup:other");
  assert.equal(gap.count, 5);
  const noRule = (data: typeof current, training = prior) =>
    assert.equal(
      describeFinding(data, gap, { ...training, window: prior.window }).failureCase?.candidate,
      undefined,
    );
  assert.equal(
    describeFinding(current, gap, { ...prior, window: current.window }).failureCase?.candidate,
    undefined,
  );
  const ambiguous = sample(23, 429);
  const nested = classifyCall(c, {
    name: "lookup",
    outcome: "failed",
    delegated: false,
    output: { code: "OUTER", statusCode: 429, error: { code: "PRIVATE_CODE" } },
  });
  noRule(evidence([...unknown, sample(21, 429), { ...ambiguous, diagnostic: nested.diagnostic }]));
  noRule(current, { ...prior, observationsComplete: false });
  noRule(current, evidence([...prior.observations, observation(29, { kind: "gap", count: 1 })]));
  noRule(current, evidence([...prior.observations, sample(4, 403)]));
  noRule(evidence([...current.observations, sample(23, 403)]));
  noRule(evidence([...unknown, sample(1, 429), sample(2, 429)]));
  noRule(evidence([...unknown, sample(21, 429), sample(22, 429, "UNRELATED")]));
  noRule(evidence([...unknown, sample(21, 429), sample(22, 429, "PRIVATE_CODE", "billing")]));
  noRule(
    evidence([
      ...unknown,
      sample(21, 429),
      sample(22, 429),
      observation(30, { kind: "gap", count: 1 }),
    ]),
  );
  const fromMessage = unknown.map((o) => {
    const data = classifyCall(
      config({ telemetry: { classify: () => ({ attributes: { httpStatus: 429 } }) } }),
      {
        name: "lookup",
        outcome: "failed",
        delegated: false,
        output: { error: { code: "PRIVATE_CODE", message: "HTTP 429" } },
      },
    );
    return {
      ...o,
      attributes: { ...data.attributes, service: "catalog" },
      diagnostic: data.diagnostic,
    };
  });
  noRule(evidence([...unknown, ...fromMessage]));
  const conflicting = classifyCall(c, {
    name: "lookup",
    outcome: "failed",
    delegated: false,
    output: { statusCode: 429, error: { code: "PRIVATE_CODE", status: 403 } },
  });
  noRule(
    evidence([
      ...current.observations,
      observation(52, {
        outcome: "failed",
        target: "lookup",
        attributes: { ...conflicting.attributes, service: "catalog" },
        diagnostic: conflicting.diagnostic,
      }),
    ]),
  );
  const coded = sample(12).diagnostic;
  const otherKey = classifyCall(
    config({ privacy: { hmacSecret: () => "another-synthetic-key-32-characters" } }),
    {
      name: "lookup",
      outcome: "failed",
      delegated: false,
      output: { error: { code: "PRIVATE_CODE" } },
    },
  );
  assert.notEqual(coded?.key, otherKey.diagnostic?.key);
  const repeated = [
    ...unknown,
    ...unknown.map((o, i) => ({
      ...o,
      id: `second-${i}`,
      attributes: { errorShape: "secondary" },
      diagnostic: undefined,
    })),
  ];
  const nextFamily = rankFindings(evidence(repeated), undefined, [], new Set(), new Set([gap.id]));
  assert.equal(nextFamily[0].metric, "classification");
  assert.notEqual(nextFamily[0].id, gap.id);
  const mixed = evidence([...unknown.slice(0, 4), sample(15, undefined, "SECOND_CODE")]);
  assert.ok(!rankFindings(mixed).some((f) => f.metric === "classification"));
});

test("repeatedly rejected findings cool down across bases unless they materially worsen", () => {
  const day = 86_400_000;
  const now = 20 * day;
  const finding = {
    id: "agent-correction",
    target: "agent",
    metric: "correction" as const,
    count: 25,
    samples: 1000,
    principals: 10,
    summary: "25/1000 corrected",
  };
  const rejected = (daysAgo: number, base: string, count = 25, samples = 1000) => ({
    ...experiment(),
    id: `rej-${daysAgo}-${base}`,
    base,
    status: "rejected" as const,
    createdAt: now - daysAgo * day,
    updatedAt: now - daysAgo * day,
    finding: { ...finding, count, samples },
  });

  assert.equal(
    isFindingCooledDown(finding, [rejected(10, "base-1")], "base-1", now),
    true,
    "same base always stays skipped",
  );
  assert.equal(
    isFindingCooledDown(finding, [rejected(1, "base-1")], "base-2", now),
    true,
    "single rejection cools down for 2 days",
  );
  assert.equal(
    isFindingCooledDown(finding, [rejected(2, "base-1")], "base-2", now),
    false,
    "single rejection expires after 2 days",
  );
  assert.equal(
    isFindingCooledDown(finding, [rejected(3, "base-2"), rejected(5, "base-1")], "base-3", now),
    true,
    "two consecutive rejections cool down for 4 days",
  );
  assert.equal(
    isFindingCooledDown(finding, [rejected(4, "base-2"), rejected(6, "base-1")], "base-3", now),
    false,
    "two consecutive rejections expire after 4 days",
  );
  assert.equal(
    isFindingCooledDown(
      finding,
      [rejected(6, "base-3"), rejected(8, "base-2"), rejected(10, "base-1")],
      "base-4",
      now,
    ),
    true,
    "three or more consecutive rejections cap cooldown at 7 days",
  );
  assert.equal(
    isFindingCooledDown(
      finding,
      [rejected(7, "base-3"), rejected(9, "base-2"), rejected(11, "base-1")],
      "base-4",
      now,
    ),
    false,
  );
  assert.equal(
    isFindingCooledDown(
      finding,
      [{ ...rejected(1, "base-2"), status: "shipped" }, rejected(2, "base-1")],
      "base-3",
      now,
    ),
    false,
    "a newer non-rejected outcome clears rejection cooldown",
  );
  assert.equal(
    isFindingCooledDown(
      { ...finding, count: 38, samples: 1000 },
      [rejected(1, "base-1", 25, 1000)],
      "base-2",
      now,
    ),
    false,
    "1.5x rate jump with 3+ more events breaks out early",
  );
  assert.equal(
    isFindingCooledDown(
      { ...finding, count: 50, samples: 2000 },
      [rejected(1, "base-1", 25, 1000)],
      "base-2",
      now,
    ),
    true,
    "higher traffic at the same rate stays in cooldown",
  );
  assert.equal(
    isFindingCooledDown(
      { ...finding, count: 5, samples: 100 },
      [rejected(1, "base-1", 3, 100)],
      "base-2",
      now,
    ),
    true,
    "fewer than 3 additional events stays in cooldown",
  );
  assert.equal(
    isFindingCooledDown(
      { ...finding, metric: "latency", count: 500, samples: 500 },
      [rejected(1, "base-1", 100, 100)],
      "base-2",
      now,
    ),
    true,
    "latency count changes never bypass cooldown",
  );
  const investigation = {
    findingId: finding.id,
    target: "agent",
    metric: "correction" as const,
    lastCheckedAt: now - 3 * day,
    lastBase: "base-2",
    lastOutcome: "no-action" as const,
    consecutiveRejections: 2,
    totalInvestigations: 2,
    lastFinding: { count: 25, samples: 1000, principals: 10 },
  };
  assert.equal(
    isFindingCooledDown(finding, [], "base-3", now, [investigation]),
    true,
    "durable investigation record enforces cooldown even when experiment history rolled over",
  );
  assert.equal(
    isFindingCooledDown(finding, [], "base-3", now, [{ ...investigation, lastOutcome: "merged" }]),
    false,
    "merged investigation record does not stay in rejection cooldown",
  );
});

test("rankFindings builds a diversified top-10 queue weighted by principals and splits named failure signatures", () => {
  const frictionPatterns = [
    "missed_intent",
    "incomplete_action",
    "excessive_detail",
    "ignored_constraint",
    "unnecessary_clarification",
  ].map((label, i) => ({
    id: `friction-${label}`,
    target: `transcript:${label}`,
    metric: "friction" as const,
    count: 25 - i,
    samples: 100,
    principals: 15 - i,
    summary: `Possible ${label}`,
  }));
  const observations = [
    ...Array.from({ length: 5 }, (_, i) =>
      observation(i, {
        target: "slack",
        session: `s-cls-${i}`,
        turn: `t-cls-${i}`,
        principal: `p-${i}`,
        outcome: "failed",
        error: { code: "CALL_FAILED" },
        attributes: { errorShape: "unexplained-shape" },
      }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      observation(100 + i, {
        target: "git__gh",
        session: `s-gh-${i}`,
        turn: `t-gh-${i}`,
        principal: `p-gh-${i}`,
        outcome: "failed",
        attributes: { failure: "gh api:jq_parse", errorCategory: "jq_parse" },
      }),
    ),
    ...Array.from({ length: 12 }, (_, i) =>
      observation(200 + i, {
        target: "noisy_single",
        session: "s-noisy",
        turn: `t-noisy-${i}`,
        principal: "p-only-one",
        outcome: "failed",
        error: { code: "TIMEOUT" },
      }),
    ),
    ...[0, 1, 2].map((i) =>
      observation(300 + i, {
        target: "search",
        session: "s-dup",
        turn: "t-dup",
        principal: `p-dup-${i}`,
        fingerprint: "same-input",
      }),
    ),
  ];
  const ranked = rankFindings(evidence(observations), undefined, frictionPatterns);
  assert.ok(ranked.length <= 10 && ranked.length >= 7);
  assert.equal(ranked[0].metric, "friction");
  assert.equal(ranked[1].metric, "classification");
  assert.equal(ranked[2].metric, "failure");
  assert.equal(
    ranked[2].target,
    "git__gh",
    "widespread failure across 6 principals outranks 12 failures from 1 principal",
  );
  assert.equal(ranked[3].metric, "redundancy");
  assert.ok(
    ranked.some((f) => f.metric === "failure" && f.summary.includes("gh api:jq_parse")),
    "recurring named failure signature becomes its own Sentry issue",
  );
});

test("split signatures are excluded from the remaining coarse failure finding", () => {
  const observations = [
    ...Array.from({ length: 3 }, (_, i) =>
      observation(i, {
        target: "git__gh",
        session: `s-sig-${i}`,
        turn: `t-sig-${i}`,
        principal: `p-sig-${i}`,
        outcome: "failed",
        attributes: { failure: "gh api:jq_parse", errorCategory: "jq_parse" },
      }),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      observation(10 + i, {
        target: "git__gh",
        session: `s-other-${i}`,
        turn: `t-other-${i}`,
        principal: `p-other-${i}`,
        outcome: "failed",
        error: { code: "TIMEOUT" },
      }),
    ),
  ];
  const failureFindings = rankFindings(evidence(observations)).filter(
    (f) => f.metric === "failure",
  );
  assert.equal(failureFindings.length, 2);
  const signature = failureFindings.find((f) => f.summary.includes("gh api:jq_parse"));
  const coarse = failureFindings.find((f) => f.summary.includes("remaining observed executions"));
  assert.deepEqual(
    [signature?.count, signature?.samples, signature?.principals],
    [3, 5, 3],
    "signature finding keeps its own count and principals",
  );
  assert.deepEqual(
    [coarse?.count, coarse?.samples, coarse?.principals],
    [2, 5, 2],
    "remaining coarse finding excludes the 3 emitted signature failures",
  );

  const singlePrincipalSameEvents = [
    ...Array.from({ length: 3 }, (_, i) =>
      observation(i, {
        target: "git__gh",
        session: `s-sig-${i}`,
        turn: `t-sig-${i}`,
        principal: "p-only-one",
        outcome: "failed",
        attributes: { failure: "gh api:jq_parse", errorCategory: "jq_parse" },
      }),
    ),
    ...Array.from({ length: 2 }, (_, i) =>
      observation(10 + i, {
        target: "git__gh",
        session: `s-other-${i}`,
        turn: `t-other-${i}`,
        principal: `p-other-${i}`,
        outcome: "failed",
        error: { code: "TIMEOUT" },
      }),
    ),
  ];
  const singleCoarse = rankFindings(evidence(singlePrincipalSameEvents)).find(
    (f) => f.metric === "failure" && f.summary.includes("remaining observed executions"),
  );
  assert.deepEqual(
    [singleCoarse?.count, singleCoarse?.samples],
    [2, 5],
    "coarse failure count stays invariant when the named signature comes from one principal",
  );
  const now = 10 * 86_400_000;
  assert.equal(
    isFindingCooledDown(
      singleCoarse!,
      [
        {
          ...experiment(),
          base: "base-1",
          status: "rejected",
          createdAt: now - 86_400_000,
          updatedAt: now - 86_400_000,
          finding: coarse!,
        },
      ],
      "base-2",
      now,
    ),
    true,
    "principal change on a named signature cannot falsely reopen the coarse finding",
  );
});

test("isFindingCooledDown reconciles stale proposed records against terminal history and triage entries", () => {
  const day = 86_400_000;
  const now = 20 * day;
  const finding = {
    id: "search-failure",
    target: "search",
    metric: "failure" as const,
    count: 4,
    samples: 100,
    principals: 2,
    summary: "Four failures",
  };
  const staleProposed = {
    findingId: finding.id,
    target: "search",
    metric: "failure" as const,
    createdAt: now - 3 * day,
    updatedAt: now - 3 * day,
    lastCheckedAt: now - 3 * day,
    lastBase: "base-2",
    lastOutcome: "proposed" as const,
    consecutiveRejections: 1,
    totalInvestigations: 2,
    lastFinding: { count: 4, samples: 100, principals: 2 },
  };
  const rejectedOnSameBase = {
    ...experiment(),
    id: "exp-base-2",
    base: "base-2",
    status: "rejected" as const,
    createdAt: now - 3 * day,
    updatedAt: now - 3 * day,
    finding,
  };
  assert.equal(
    isFindingCooledDown(finding, [rejectedOnSameBase], "base-3", now, [staleProposed]),
    true,
    "terminal rejected experiment supersedes stale proposed record and advances streak to 4-day cooldown",
  );
  const triagedOnly = {
    ...experiment(),
    id: "successor-exp",
    base: "base-2",
    status: "coding" as const,
    createdAt: now - day,
    updatedAt: now - day,
    finding: { ...finding, id: "other-finding" },
    triage: [{ finding, outcome: "no-action" as const, reason: "Skipped earlier in cycle" }],
  };
  assert.equal(
    isFindingCooledDown(finding, [triagedOnly], "base-3", now, []),
    true,
    "triage entry keeps a declined finding cooled down even if its own writes failed",
  );

  const thirdRejectionRecord = {
    findingId: finding.id,
    target: "search",
    metric: "failure" as const,
    createdAt: now - 10 * day,
    updatedAt: now - 3 * day,
    lastCheckedAt: now - 3 * day,
    lastBase: "base-2",
    lastOutcome: "no-action" as const,
    consecutiveRejections: 3,
    totalInvestigations: 3,
    lastFinding: { count: 4, samples: 100, principals: 2 },
  };
  const laterSuccessorSave = {
    ...experiment(),
    id: "successor-same-base",
    base: "base-2",
    status: "review" as const,
    createdAt: now - 3 * day,
    updatedAt: now - 3 * day + 60_000,
    finding: { ...finding, id: "other-finding" },
    triage: [{ finding, outcome: "no-action" as const, reason: "Declined on base-2" }],
  };
  assert.equal(
    isFindingCooledDown(finding, [laterSuccessorSave], "base-3", now, [thirdRejectionRecord]),
    true,
    "newer successor save on the same base preserves the recorded 7-day backoff instead of flattening to 2 days",
  );
});

test("singleton named failure signatures stay represented in the coarse failure finding", () => {
  const fiveSingletons = ["auth", "timeout", "conflict", "rate_limit", "not_found"].map((cat, i) =>
    observation(i, {
      target: "git__gh",
      session: `s-${i}`,
      turn: `t-${i}`,
      principal: `p-${i}`,
      outcome: "failed",
      attributes: { failure: `gh api:${cat}`, errorCategory: cat },
    }),
  );
  const failures = rankFindings(evidence(fiveSingletons)).filter((f) => f.metric === "failure");
  assert.equal(failures.length, 1);
  assert.deepEqual([failures[0]?.count, failures[0]?.samples, failures[0]?.principals], [5, 5, 5]);
});

test("overview rolls up categorized cross-tool failureThemes without generic or uncategorized noise", () => {
  const data = evidence([
    observation(1, {
      target: "git__gh",
      principal: "p1",
      outcome: "failed",
      attributes: { errorCategory: "permission" },
    }),
    observation(2, {
      target: "call_kit_service",
      principal: "p2",
      outcome: "failed",
      attributes: { errorCategory: "permission" },
    }),
    observation(3, {
      target: "call_kit_service",
      principal: "p3",
      outcome: "failed",
      attributes: { errorCategory: "permission" },
    }),
    observation(4, {
      target: "bash",
      principal: "p1",
      outcome: "failed",
      error: { code: "TIMEOUT" },
    }),
    observation(5, {
      target: "slack",
      principal: "p1",
      outcome: "failed",
      error: { code: "CALL_FAILED" },
      attributes: { errorCategory: "other" },
    }),
    observation(6, {
      target: "git__gh",
      principal: "p4",
      outcome: "failed",
      repeatBlocked: true,
      attributes: { errorCategory: "permission" },
    }),
  ]);
  const summary = overview(data);
  assert.deepEqual(summary.failureThemes, [
    {
      theme: "permission",
      failures: 3,
      tools: 2,
      principals: 3,
      topTools: ["call_kit_service", "git__gh"],
    },
    {
      theme: "TIMEOUT",
      failures: 1,
      tools: 1,
      principals: 1,
      topTools: ["bash"],
    },
  ]);
});

test("tool correction findings use distinct turns as samples for cooldown rate comparisons", () => {
  const priorTurns = Array.from({ length: 40 }, (_, i) =>
    observation(i, {
      target: "search",
      session: `ps-${i}`,
      turn: `pt-${i}`,
      principal: `pp-${i % 4}`,
    }),
  );
  const priorFeedback = Array.from({ length: 4 }, (_, i) =>
    observation(100 + i, {
      kind: "feedback",
      target: "search",
      session: `ps-${i}`,
      turn: `pt-${i}`,
      principal: `pp-${i % 4}`,
      feedback: "correction",
      confidence: 1,
    }),
  );
  const [priorCorrection] = rankFindings(evidence([...priorTurns, ...priorFeedback])).filter(
    (f) => f.metric === "correction",
  );
  assert.deepEqual([priorCorrection?.count, priorCorrection?.samples], [4, 40]);

  const currentCalls = Array.from({ length: 40 }, (_, i) =>
    Array.from({ length: 4 }, (_, j) =>
      observation(200 + i * 4 + j, {
        target: "search",
        session: `cs-${i}`,
        turn: `ct-${i}`,
        principal: `cp-${i % 4}`,
      }),
    ),
  ).flat();
  const currentFeedback = Array.from({ length: 8 }, (_, i) =>
    observation(500 + i, {
      kind: "feedback",
      target: "search",
      session: `cs-${i}`,
      turn: `ct-${i}`,
      principal: `cp-${i % 4}`,
      feedback: "correction",
      confidence: 1,
    }),
  );
  const [currentCorrection] = rankFindings(evidence([...currentCalls, ...currentFeedback])).filter(
    (f) => f.metric === "correction",
  );
  assert.deepEqual([currentCorrection?.count, currentCorrection?.samples], [8, 40]);
  const day = 86_400_000;
  const now = 10 * day;
  assert.equal(
    isFindingCooledDown(
      currentCorrection!,
      [
        {
          ...experiment(),
          base: "base-1",
          status: "rejected",
          createdAt: now - day,
          updatedAt: now - day,
          finding: priorCorrection!,
        },
      ],
      "base-2",
      now,
    ),
    false,
    "doubled per-turn correction rate breaks out even with 4x more calls per turn",
  );
});

test("latency and redundancy rank by observed callers rather than feedback authors", () => {
  const widespreadSlow = Array.from({ length: 10 }, (_, i) =>
    observation(i, {
      target: "wide_tool",
      session: `ws-${i}`,
      turn: `wt-${i}`,
      principal: `wp-${i}`,
      durationMs: 5000,
    }),
  );
  const narrowSlow = Array.from({ length: 5 }, (_, i) =>
    observation(100 + i, {
      target: "narrow_tool",
      session: `ns-${i}`,
      turn: `nt-${i}`,
      principal: "np-0",
      durationMs: 5000,
    }),
  );
  const narrowFeedback = observation(150, {
    kind: "feedback",
    target: "narrow_tool",
    session: "ns-0",
    turn: "nt-0",
    principal: "np-0",
    feedback: "correction",
    confidence: 1,
  });
  const prior = evidence([
    observation(900, { target: "narrow_tool", session: "old", turn: "old", principal: "np-0" }),
    observation(901, {
      kind: "feedback",
      target: "narrow_tool",
      session: "old",
      turn: "old",
      principal: "np-0",
      feedback: "correction",
      confidence: 1,
    }),
  ]);
  const latency = rankFindings(
    evidence([...widespreadSlow, ...narrowSlow, narrowFeedback]),
    prior,
  ).filter((f) => f.metric === "latency");
  assert.equal(latency[0]?.target, "wide_tool");
  assert.equal(latency[0]?.principals, 10);
  assert.equal(latency[1]?.target, "narrow_tool");
  assert.equal(latency[1]?.principals, 1);

  const wideRepeat = Array.from({ length: 3 }, (_, i) => [
    observation(200 + i * 2, {
      target: "wide_repeat",
      session: `wr-${i}`,
      turn: `wrt-${i}`,
      principal: `wrp-${i}`,
      fingerprint: "dup",
    }),
    observation(201 + i * 2, {
      target: "wide_repeat",
      session: `wr-${i}`,
      turn: `wrt-${i}`,
      principal: `wrp-${i}`,
      fingerprint: "dup",
    }),
  ]).flat();
  const narrowRepeat = Array.from({ length: 5 }, (_, i) =>
    observation(300 + i, {
      target: "narrow_repeat",
      session: "nr-0",
      turn: "nrt-0",
      principal: "nrp-0",
      fingerprint: "dup",
    }),
  );
  const redundancy = rankFindings(evidence([...wideRepeat, ...narrowRepeat])).filter(
    (f) => f.metric === "redundancy",
  );
  assert.equal(redundancy[0]?.target, "wide_repeat");
  assert.equal(redundancy[0]?.principals, 3);
  assert.equal(redundancy[1]?.target, "narrow_repeat");
  assert.equal(redundancy[1]?.principals, 1);
});
