import { test, mock } from "node:test";
import assert from "node:assert/strict";
import {
  config,
  experiment,
  candidate,
  evidence,
  observation,
  BASE,
  HEAD,
  MERGED,
} from "./fixtures.js";
import type { RecoveryWrite } from "../../extension/lib/storage.js";
import type {
  Active,
  Experiment,
  InvestigationRecord,
  ReviewFeedback,
} from "../../extension/lib/types.js";

const c = config();
let metadata = evidence();
let feedback: ReviewFeedback = {
  comments: [],
  reviews: [],
  threads: [],
};
let writes: string[] = [];
let active: Active;
const records = new Map<string, unknown>();
let monitored: string[] = [];
let monitorStatus: Experiment["status"] = "shipped";
let failJournal = false;
let prState: Record<string, unknown> = { state: "open", draft: false };
let inspectionChecks: Experiment["checks"] = [];
let inspectionOutputs: { name: string; text: string; url?: string }[] = [];
let observationWindow: { complete: boolean; values: unknown[] } = { complete: false, values: [] };
let sandboxChecks: Experiment["checks"] = [];
let previewChecks: Experiment["checks"] = [];
let verified: string[] = [];
let verifiedBaselines: string[] = [];
let releasedLeases = 0;
let mergeError: Error | undefined;
const readWindows: { from: number; to: number }[] = [];
const db = {
  async active() {
    return structuredClone(active);
  },
  async renew() {},
  async list(prefix: string) {
    return [...records]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => structuredClone(value));
  },
  async observations() {
    return structuredClone(observationWindow);
  },
  async acquire() {
    return structuredClone(active);
  },
  async purge() {},
  async get(key: string) {
    return structuredClone(records.get(key) ?? null);
  },
  async put(key: string, value: unknown) {
    if (key === "release:last" && failJournal) throw new Error("Journal unavailable");
    records.set(key, structuredClone(value));
  },
  async save(_lease: unknown, value: Experiment | null, recovery?: RecoveryWrite) {
    if (recovery) records.set(recovery.key, structuredClone(recovery.value));
    active.experiment = structuredClone(value);
  },
  async release() {
    releasedLeases++;
  },
};
mock.module("../../extension/extension.js", { exports: { default: { config: c } } });
mock.module("../../extension/lib/store.js", {
  exports: { store: () => db, storageBackend: () => "blob" },
});
mock.module("../../extension/lib/monitor.js", {
  exports: {
    monitorRelease: async (_config: unknown, e: Experiment) => {
      monitored.push(e.id);
      e.status = monitorStatus;
      return e;
    },
  },
});
const { GitHub, Vercel } = await import("../../extension/lib/providers.js");
mock.method(GitHub.prototype, "api", async () => ({ id: 1, full_name: "fixture/agent" }));
mock.method(GitHub.prototype, "feedback", async () => structuredClone(feedback));
mock.method(Vercel.prototype, "api", async () => ({
  id: "prj_fixture",
  accountId: "team_fixture",
  link: { repoId: 1 },
}));
const review = await import("../../extension/lib/review.js");
mock.module("../../extension/lib/review.js", {
  exports: {
    ...review,
    inspectCandidate: async () => ({
      checks: inspectionChecks,
      outputs: structuredClone(inspectionOutputs),
      feedback,
      pr: prState,
    }),
    reviewFingerprint: () => "reviewed",
    mergeExact: async () => {
      if (mergeError) throw mergeError;
      writes.push("merge");
      return MERGED;
    },
  },
});
mock.module("../../extension/lib/agent-runs.js", {
  exports: {
    readAgentRuns: async (_config: unknown, window: { from: number; to: number }) => {
      readWindows.push(window);
      return structuredClone(metadata);
    },
  },
});
let traceInsights: unknown;
let tracedRuns: { id: string }[] = [];
const traces = await import("../../extension/lib/traces.js");
mock.module("../../extension/lib/traces.js", {
  exports: {
    ...traces,
    readTraces: async (_config: unknown, runs: { id: string }[]) => {
      tracedRuns = runs;
      if (traceInsights instanceof Error) throw traceInsights;
      return structuredClone(traceInsights);
    },
  },
});
const hosted = await import("../../extension/lib/hosted.js");
mock.module("../../extension/lib/hosted.js", {
  exports: {
    ...hosted,
    createHostedRunner: () => ({
      verify: async (proposal: { head: string }) => {
        verified.push(proposal.head);
        return structuredClone(sandboxChecks);
      },
      deploy: async () => {
        writes.push("deploy");
      },
    }),
  },
});
const verification = await import("../../extension/lib/verify.js");
mock.module("../../extension/lib/verify.js", {
  exports: {
    ...verification,
    verifyChange: async (
      _config: unknown,
      _candidate: unknown,
      _platform: unknown,
      recovery?: Parameters<typeof verification.verifyChange>[3],
    ) => {
      const checks = structuredClone(previewChecks);
      if (recovery && checks.length && checks.every((check) => check.status === "passed"))
        checks.push(
          await recovery({
            ...released().release!.baseline,
            environment: "preview" as const,
            sha: HEAD,
          }),
        );
      return checks;
    },
    verifyRelease: async (_config: unknown, deployment: { id: string }) => {
      verifiedBaselines.push(deployment.id);
      return { checks: [{ name: "baseline", status: "passed", reason: "Healthy fixture" }] };
    },
  },
});
const { prepare, advance, acceptAnalysis, acceptReview, finish } =
  await import("../../extension/lib/controller.js");
const owner = {
  authenticator: "basic",
  principalId: "owner",
  principalType: "user" as const,
  attributes: {},
};
const ctx = {
  toolName: "self-improvement__cycle",
  callId: "call",
  session: {
    id: "owner-run",
    auth: { current: owner, initiator: owner },
  },
  conversation: { space: { type: "direct", visibility: "private" } },
} as Parameters<typeof prepare>[0];
const released = (): Experiment => ({
  ...experiment(),
  id: "released",
  status: "shipped",
  release: {
    sha: MERGED,
    baseline: {
      id: "baseline",
      sha: BASE,
      url: "https://baseline.example.com",
      teamId: "team_fixture",
      projectId: "prj_fixture",
      environment: "production",
      ready: true,
    },
    baselineChecks: [],
    deployment: {
      id: "released",
      sha: MERGED,
      url: "https://released.example.com",
      teamId: "team_fixture",
      projectId: "prj_fixture",
      environment: "production",
      ready: true,
    },
  },
});
function reset(e: Experiment) {
  records.clear();
  feedback = { comments: [], reviews: [], threads: [] };
  writes = [];
  metadata = evidence();
  monitored = [];
  monitorStatus = "shipped";
  failJournal = false;
  prState = { state: "open", draft: false };
  inspectionChecks = [];
  inspectionOutputs = [];
  observationWindow = { complete: false, values: [] };
  sandboxChecks = [];
  previewChecks = [];
  verified = [];
  verifiedBaselines = [];
  releasedLeases = 0;
  mergeError = undefined;
  c.policy.mode = "propose";
  active = { lease: { owner: "owner", fence: 1, until: Date.now() + 60_000 }, experiment: e };
}
test("analysis and PR review still monitor the last production release", async () => {
  for (const status of ["analyzing", "review"] as const) {
    reset({ ...experiment(), id: "pending", status, candidate: candidate() });
    records.set("release:last", released());
    const result = await prepare(ctx);
    assert.deepEqual(monitored, ["released"]);
    assert.equal(active.experiment!.id, "pending");
    assert.equal(result.action, status === "analyzing" ? "analyze" : "wait");
  }
});
test("release recovery pauses and later resumes a pending experiment", async () => {
  for (const status of ["blocked", "rolled-back"] as const) {
    reset({ ...experiment(), id: "pending", status: "review", candidate: candidate() });
    records.set("release:last", released());
    monitorStatus = status;
    await prepare(ctx);
    assert.equal(active.experiment!.id, "released");
    assert.equal(active.experiment!.status, status);
    assert.equal((records.get("resume:experiment") as Experiment).id, "pending");
  }
  active.experiment = { ...experiment(), id: "revert", status: "rejected" };
  records.set("release:last", null);
  assert.equal((await prepare(ctx)).report!.status, "recovery-blocked");
  assert.equal((records.get("resume:experiment") as Experiment).id, "pending");
  active.experiment = { ...released(), id: "revert" };
  monitorStatus = "shipped";
  records.set("release:last", null);
  await prepare(ctx);
  assert.equal(active.experiment!.id, "pending");
  assert.equal(records.get("resume:experiment"), null);
});
test("a failed release journal write is retried before discarding shipped recovery state", async () => {
  reset(released());
  failJournal = true;
  assert.equal((await prepare(ctx)).report!.status, "setup-blocked");
  assert.equal(active.experiment!.status, "shipped");
  assert.equal(monitored.length, 0);
  failJournal = false;
  records.set(`analysis:${new Date().toISOString().slice(0, 10)}`, { status: "no-findings" });
  await prepare(ctx);
  assert.equal((records.get("release:last") as Experiment).id, "released");
  assert.deepEqual(monitored, ["released"]);
});

test("proposal mode blocks new writes while resuming merge and deployment intents", async (t) => {
  for (const status of ["merging", "deploying"] as const) {
    const e = { ...released(), status, candidate: candidate(), reviewedDigest: "reviewed" };
    reset(e);
    c.release = {
      deploy: async () => {
        writes.push("deploy");
      },
    };
    const api = t.mock.method(GitHub.prototype, "api", async (path: string) =>
      path.includes("/commits/")
        ? { commit: { verification: { verified: true } } }
        : {
            merged: status === "deploying",
            merge_commit_sha: MERGED,
            head: { sha: candidate().head },
          },
    );
    const main = t.mock.method(GitHub.prototype, "main", async () => MERGED);
    const production = t.mock.method(Vercel.prototype, "deployment", async () =>
      writes.includes("deploy") ? e.release!.deployment! : e.release!.baseline,
    );
    assert.equal((await advance(active.lease)).action, "done");
    assert.deepEqual(writes, []);
    assert.equal(active.experiment!.status, status);
    api.mock.restore();
    main.mock.restore();
    production.mock.restore();
  }
});
test("truncated local observations do not suppress complete independent run failures", async (t) => {
  reset(experiment());
  active.experiment = null;
  metadata = {
    ...evidence(),
    runs: [0, 1].map((i) => ({ id: `run-${i}`, status: "failed", scheduled: false, createdAt: 1 })),
  };
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const result = await prepare(ctx);
  assert.equal(result.action, "analyze");
  assert.equal(active.experiment!.finding.metric, "failure");
  assert.equal(active.experiment!.finding.samples, 2);
});
test("oversized review text stays classifiable and bounded across resumed cycles", async () => {
  reset({
    ...experiment(),
    status: "review",
    candidate: candidate(),
    verifiedHead: candidate().head,
    previewHead: candidate().head,
  });
  feedback.comments = Array.from({ length: 60 }, (_, i) => ({
    id: String(i),
    url: `https://github.com/fixture/comment/${i}`,
    body: "大量のコメント".repeat(10000),
  }));
  feedback.reviews = feedback.comments.map((comment, i) => ({
    id: `review-${i}`,
    state: i === 0 ? "CHANGES_REQUESTED" : "COMMENTED",
    body: comment.body,
    submittedAt: "2026-11-12T00:00:00Z",
  }));
  feedback.threads = feedback.comments.map((comment, i) => ({
    id: `thread-${i}`,
    resolved: i !== 0,
    outdated: i % 2 === 0,
    body: comment.body,
  }));
  const result = await advance(active.lease);
  assert.equal(result.action, "review");
  assert.ok(Buffer.byteLength(result.payload!) < 200_000);
  const display = JSON.parse(result.payload!).feedback;
  assert.ok(display.omittedComments >= 10);
  assert.ok(Buffer.byteLength(JSON.stringify(display.comments)) < 20_002);
  assert.equal(display.comments.at(-1).id, "59");
  assert.ok(display.commentsDigest);
  for (const key of ["reviews", "threads"] as const) {
    assert.ok(Buffer.byteLength(JSON.stringify(display[key])) < 30_000);
    assert.deepEqual(
      display[key].map(({ body: _body, ...metadata }: { body: string }) => metadata),
      feedback[key].map(({ body: _body, ...metadata }) => metadata),
    );
    assert.ok(display[`${key}Digest`]);
  }
  const resumed = await prepare(ctx);
  assert.ok(Buffer.byteLength(resumed.payload!) < 100_000);
  for (const key of ["commentsDigest", "reviewsDigest", "threadsDigest"])
    assert.equal(JSON.parse(resumed.payload!).feedback[key], display[key]);
  feedback.comments[0].body += " edited";
  feedback.reviews[0].body += " edited";
  feedback.threads[0].body += " edited";
  const edited = await advance(active.lease);
  for (const key of ["commentsDigest", "reviewsDigest", "threadsDigest"])
    assert.notEqual(JSON.parse(edited.payload!).feedback[key], display[key]);
});
test("private status requires an owner-exclusive direct conversation", async () => {
  reset(experiment());
  const status = (await import("../../extension/tools/status.js")).default;
  const owner = {
    authenticator: "basic",
    principalId: "owner",
    principalType: "user",
    attributes: {},
  };
  const context = (space: unknown) =>
    ({ session: { auth: { current: owner, initiator: owner } }, conversation: { space } }) as never;
  for (const space of [
    undefined,
    { type: "shared", visibility: "private" },
    { type: "shared", visibility: "public" },
    { type: "direct" },
  ]) {
    await assert.rejects(async () => {
      await status.execute!({}, context(space));
    }, /private direct/);
  }
  const result = await status.execute!({}, context({ type: "direct", visibility: "private" }));
  assert.ok(result && "active" in result);
  assert.equal(result.active!.id, "fixture");
});
test("a rejected recovery PR blocks new work even without a paused experiment", async (t) => {
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  reset({ ...experiment(), id: "revert-fixture", status: "rejected", candidate: candidate() });
  const result = await prepare(ctx);
  assert.equal(result.report!.status, "recovery-blocked");
  assert.equal(active.experiment!.id, "revert-fixture");
  assert.equal(active.experiment!.status, "blocked");
});

test("an externally merged verified proposal completes without blocking later cycles", async (t) => {
  reset({ ...experiment(), status: "ready", candidate: candidate(), verifiedHead: HEAD });
  prState = { state: "closed", merged: true, head: { sha: HEAD }, merge_commit_sha: MERGED };
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { id: 1, full_name: "fixture/agent" },
  );
  assert.equal((await advance(active.lease)).action, "done");
  assert.equal(active.experiment!.status, "merged");
  records.set(`analysis:${new Date().toISOString().slice(0, 10)}`, { status: "no-findings" });
  await prepare(ctx);
  assert.equal(active.experiment, null);
  assert.deepEqual(writes, []);
});
test("an externally merged unverified head remains blocked", async () => {
  reset({ ...experiment(), status: "review", candidate: candidate(), verifiedHead: HEAD });
  prState = { state: "closed", merged: true, head: { sha: BASE }, merge_commit_sha: MERGED };
  await advance(active.lease);
  assert.equal(active.experiment!.status, "blocked");
});
test("a moving base exits merging so normal review can update and reverify the candidate", async (t) => {
  reset({ ...released(), status: "merging", candidate: candidate(), reviewedDigest: "reviewed" });
  c.policy.mode = "ship";
  t.mock.method(GitHub.prototype, "api", async () => ({ merged: false }));
  t.mock.method(GitHub.prototype, "main", async () => MERGED);
  t.mock.method(Vercel.prototype, "deployment", async () => released().release!.baseline);
  inspectionChecks = [{ name: "up-to-date branch", status: "pending", reason: "Main moved" }];
  assert.equal((await advance(active.lease)).action, "wait");
  assert.equal(active.experiment!.status, "review");
  assert.equal(active.experiment!.release, undefined);
  assert.deepEqual(writes, []);
});
test("production already serving the verified release is adopted even when main advanced", async (t) => {
  reset({ ...released(), status: "deploying", candidate: candidate() });
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { merged: true, merge_commit_sha: MERGED, head: { sha: HEAD } },
  );
  t.mock.method(GitHub.prototype, "main", async () => "d".repeat(40));
  t.mock.method(Vercel.prototype, "deployment", async () => released().release!.deployment!);
  await advance(active.lease);
  assert.equal(active.experiment!.status, "shipped");
  assert.deepEqual(monitored, ["released"]);
  assert.deepEqual(writes, []);
});
test("ready but unaliased deployment attempts stop waiting after the reconciliation deadline", async (t) => {
  const e = { ...released(), status: "deploying" as const, candidate: candidate() };
  e.release!.deployment = undefined;
  e.release!.deployStartedAt = Date.now() - 1_200_001;
  e.release!.deployAttempts = c.policy.maxAttempts;
  reset(e);
  c.policy.mode = "ship";
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { merged: true, merge_commit_sha: MERGED, head: { sha: HEAD } },
  );
  t.mock.method(GitHub.prototype, "main", async () => MERGED);
  t.mock.method(Vercel.prototype, "deployment", async () => e.release!.baseline);
  t.mock.method(Vercel.prototype, "deploymentAttempts", async () => [
    { id: "attempt", state: "READY" },
  ]);
  assert.equal((await advance(active.lease)).action, "done");
  assert.equal(active.experiment!.status, "blocked");
  assert.deepEqual(writes, []);
});
test("failed sandbox verification is recorded once per immutable candidate head", async (t) => {
  reset({ ...experiment(), status: "review", candidate: candidate(), reviewedDigest: "reviewed" });
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  sandboxChecks = [{ name: "candidate tests", status: "failed", reason: "Regression fails" }];
  await advance(active.lease);
  await advance(active.lease);
  assert.deepEqual(verified, [HEAD]);
  active.experiment!.candidate!.head = MERGED;
  await advance(active.lease);
  assert.deepEqual(verified, [HEAD, MERGED]);
});
test("quiet completed cycles settle readiness and release their lease", async (t) => {
  reset(experiment());
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  active.experiment = null;
  const cycle = (await import("../../extension/tools/cycle.js")).default;
  await cycle.execute!({ hours: 24 }, ctx as never);
  const last = records.get("cycle:last") as { status: string; at: string };
  assert.equal(last.status, "insufficient-evidence");
  assert.ok(Date.parse(last.at) > 0);
  assert.equal(releasedLeases, 1);
});
test("cycle:last is written only by the current lease holder or the cycle tool", async () => {
  reset({ ...experiment(), status: "merged" });
  const stale = { ...active.lease, fence: 0 };
  await finish(stale);
  assert.equal(records.get("cycle:last"), undefined);
  active.lease.until = Date.now() - 1;
  await finish(active.lease);
  assert.equal(records.get("cycle:last"), undefined);
  active.lease.until = Date.now() + 60_000;
  await finish(active.lease);
  assert.equal((records.get("cycle:last") as { status: string }).status, "merged");
});
test("every cycle root, including quiet ones, is excluded from later evidence", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const quiet = await prepare({ ...ctx, session: { ...ctx.session, id: "quiet-cycle" } });
  assert.equal(quiet.action, "done");
  const { pseudonym } = await import("../../extension/lib/observe.js");
  const root = pseudonym(c, "quiet-cycle");
  assert.ok(records.has(`cycle-root:${root}`));
  metadata = {
    ...evidence(),
    runs: [0, 1].map((i) => ({
      id: `cycle-run-${i}`,
      sessionId: "quiet-cycle",
      status: "failed",
      scheduled: false,
      createdAt: 1,
    })),
  };
  const now = Date.now();
  observationWindow = {
    complete: true,
    values: [0, 1, 2].map((i) =>
      observation(i, { at: now - 1000 + i, target: "bash", outcome: "failed", session: root }),
    ),
  };
  const next = await prepare({ ...ctx, callId: "next" });
  assert.equal(next.action, "done");
  assert.equal(next.report!.usage?.runs, 0);
});
test("recovery-blocked cycles release their acquired lease", async () => {
  reset({ ...experiment(), id: "revert-fixture", status: "rejected" });
  const cycle = (await import("../../extension/tools/cycle.js")).default;
  await cycle.execute!({ hours: 24 }, ctx as never);
  assert.equal(releasedLeases, 1);
});
test("only verified feedback threads owned by the publishing bot are auto-resolved", async (t) => {
  reset({
    ...experiment(),
    status: "review",
    candidate: {
      ...candidate(),
      addressedThreads: ["own-bot", "human", "other-bot", "unknown"],
    },
    verifiedHead: HEAD,
    previewHead: HEAD,
  });
  feedback.threads = ["own-bot", "human", "other-bot", "unknown"].map((id) => ({
    id,
    resolved: false,
    outdated: false,
    body: "Review finding",
    canAutoResolve: id === "unknown" ? undefined : id === "own-bot",
  }));
  const resolved: string[] = [];
  t.mock.method(GitHub.prototype, "resolveThread", async (id: string) => {
    resolved.push(id);
  });
  await advance(active.lease);
  assert.deepEqual(resolved, ["own-bot"]);
});
test("a changed production baseline is reverified before merging and used for recovery", async (t) => {
  const e = {
    ...released(),
    status: "merging" as const,
    candidate: candidate(),
    reviewedDigest: "reviewed",
  };
  e.release!.deployment = undefined;
  reset(e);
  c.policy.mode = "ship";
  inspectionChecks = [{ name: "required check", status: "passed", reason: "Verified fixture" }];
  t.mock.method(GitHub.prototype, "api", async () => ({ merged: false }));
  t.mock.method(GitHub.prototype, "main", async () => (writes.includes("merge") ? MERGED : BASE));
  const baseline = { ...e.release!.baseline, id: "new-baseline" };
  t.mock.method(Vercel.prototype, "deployment", async () =>
    writes.includes("deploy") ? released().release!.deployment! : baseline,
  );
  await advance(active.lease);
  assert.equal(active.experiment!.release!.baseline.id, "new-baseline");
  assert.deepEqual(verifiedBaselines, ["new-baseline"]);
  assert.deepEqual(writes, ["merge", "deploy"]);
});
test("pending GitHub merge policy returns to review without discarding the candidate", async (t) => {
  const e = {
    ...released(),
    status: "merging" as const,
    candidate: candidate(),
    reviewedDigest: "reviewed",
  };
  e.release!.deployment = undefined;
  reset(e);
  c.policy.mode = "ship";
  mergeError = new review.MergePolicyBlocked("GitHub mergeability is UNKNOWN");
  inspectionChecks = [{ name: "required check", status: "passed", reason: "Verified fixture" }];
  t.mock.method(GitHub.prototype, "api", async () => ({ merged: false }));
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  t.mock.method(Vercel.prototype, "deployment", async () => e.release!.baseline);
  assert.equal((await advance(active.lease)).action, "wait");
  assert.equal(active.experiment!.status, "review");
  assert.equal(active.experiment!.candidate!.head, HEAD);
  assert.equal(active.experiment!.release, undefined);
  assert.deepEqual(writes, []);
});

test("a newer production release completes superseded deployment reconciliation in proposal mode", async (t) => {
  const e = { ...released(), status: "deploying" as const, candidate: candidate() };
  e.release!.deployment = undefined;
  reset(e);
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { merged: true, merge_commit_sha: MERGED, head: { sha: HEAD } },
  );
  t.mock.method(GitHub.prototype, "main", async () => "d".repeat(40));
  t.mock.method(Vercel.prototype, "deployment", async () => ({
    ...released().release!.deployment!,
    id: "newer",
    sha: "d".repeat(40),
  }));
  await advance(active.lease);
  assert.equal(active.experiment!.status, "superseded");
  assert.deepEqual(writes, []);
});

test("analyst acceptance requires all fetched feedback to fit the classified evidence", async () => {
  const { boundFeedback } = await import("../../extension/lib/providers.js");
  const complete = {
    comments: [
      { id: "warning", body: "A complete warning", url: "https://github.com/fixture/comment" },
    ],
    reviews: [],
    threads: [],
  };
  const flooded = {
    ...complete,
    comments: Array.from({ length: 60 }, (_, i) => ({
      id: String(i),
      body: i === 0 ? "Early security warning" : "Routine message",
      url: `https://github.com/fixture/comment/${i}`,
    })),
  };
  const shortened = {
    ...complete,
    reviews: [
      {
        id: "review",
        body: "Review warning".repeat(1000),
        state: "COMMENTED",
        submittedAt: "2026-11-20T00:00:00Z",
      },
    ],
  };
  const legacy = boundFeedback(shortened);
  delete legacy.truncated;
  for (const raw of [flooded, shortened, legacy, complete]) {
    const bounded = boundFeedback(raw);
    reset({
      ...experiment(),
      status: "review",
      candidate: candidate(),
      reviewDigest: "observed",
      feedback: bounded,
    });
    await acceptReview(
      active.lease,
      JSON.stringify({ action: "accept", reason: "Reviewed the displayed evidence" }),
    );
    assert.equal(active.experiment!.reviewedDigest, raw === complete ? "observed" : undefined);
    if (raw !== complete) assert.match(active.experiment!.reason!, /omitted|truncated/i);
  }
});
test("incomplete feedback cannot start a new deployment while resuming a merged release", async (t) => {
  const e = { ...released(), status: "deploying" as const, candidate: candidate() };
  e.release!.deployment = undefined;
  reset(e);
  c.policy.mode = "ship";
  feedback.comments = [
    {
      id: "long-warning",
      body: "Do not ship. ".repeat(1000),
      url: "https://github.com/fixture/comment",
    },
  ];
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { merged: true, merge_commit_sha: MERGED, head: { sha: HEAD } },
  );
  t.mock.method(GitHub.prototype, "main", async () => MERGED);
  t.mock.method(Vercel.prototype, "deployment", async () => e.release!.baseline);
  assert.equal((await advance(active.lease)).action, "done");
  assert.deepEqual(writes, []);
  assert.equal(active.experiment!.release!.deployStartedAt, undefined);
  assert.match(active.experiment!.reason!, /omitted|truncated/i);
});

test("proposal mode does not loop on update-branch when main advances", async (t) => {
  reset({
    ...experiment(),
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    previewHead: HEAD,
    reviewedDigest: "reviewed",
  });
  c.policy.mode = "propose";
  inspectionChecks = [{ name: "up-to-date branch", status: "pending", reason: "Main moved" }];
  const apiCalls: string[] = [];
  t.mock.method(GitHub.prototype, "api", async (path: string) => {
    apiCalls.push(path);
    return { id: 1, full_name: "fixture/agent" };
  });
  t.mock.method(GitHub.prototype, "main", async () => MERGED);
  const result = await advance(active.lease);
  assert.equal(result.action, "done");
  assert.equal(
    apiCalls.some((path) => path.includes("update-branch")),
    false,
  );
  assert.equal(active.experiment!.baseUpdate, undefined);
});

test("oversized check-run outputs stay bounded inside reviewPayload while preserving diff and failures", async () => {
  reset({
    ...experiment(),
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    previewHead: HEAD,
  });
  inspectionChecks = [
    { name: "failing-ci", status: "failed", reason: "Test failed" },
    { name: "passing-ci", status: "passed", reason: "Passed" },
  ];
  inspectionOutputs = [
    ...Array.from({ length: 60 }, (_, i) => ({
      name: `passing-ci-${i}`,
      text: "verbose passing log line\n".repeat(400),
    })),
    { name: "failing-ci", text: "AssertionError: expected 1 to equal 2" },
    { name: "actual candidate diff", text: "modified agent/tool.ts\n@@ -1 +1 @@\n-old\n+fixed" },
  ];
  const result = await advance(active.lease);
  assert.equal(result.action, "review");
  assert.ok(Buffer.byteLength(result.payload!) < 200_000);
  const parsed = JSON.parse(result.payload!);
  assert.ok(
    parsed.outputs.some(
      (output: { name: string; text: string }) =>
        output.name === "actual candidate diff" && output.text.includes("+fixed"),
    ),
  );
  assert.ok(
    parsed.outputs.some(
      (output: { name: string; text: string }) =>
        output.name === "failing-ci" && output.text.includes("AssertionError"),
    ),
  );
});

test("partial observation windows in prepare still surface concrete tool failures", async (t) => {
  reset(experiment());
  active.experiment = null;
  observationWindow = {
    complete: false,
    values: [
      observation(1, { target: "search", outcome: "failed" }),
      observation(2, { target: "search", outcome: "failed" }),
    ],
  };
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const result = await prepare(ctx);
  assert.equal(result.action, "analyze");
  assert.equal(active.experiment!.finding.target, "search");
  assert.equal(active.experiment!.finding.metric, "failure");
  assert.equal(JSON.parse(result.payload!).source.observationsComplete, false);
});

test("candidate diffs over 80KB with newlines, escapes and multibyte text stay verbatim or fail closed", async () => {
  const unit = '+const note = "日本語\\\\line";\n';
  const largeDiff = unit.repeat(2600);
  assert.ok(Buffer.byteLength(JSON.stringify(largeDiff)) > 90_000);
  reset({
    ...experiment(),
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    previewHead: HEAD,
  });
  inspectionChecks = [{ name: "failing-ci", status: "failed", reason: "Test failed" }];
  inspectionOutputs = [
    ...Array.from({ length: 40 }, (_, i) => ({
      name: `passing-ci-${i}`,
      text: "verbose log\n".repeat(400),
    })),
    { name: "failing-ci", text: "AssertionError: boom" },
    { name: "actual candidate diff", text: largeDiff },
  ];
  const result = await advance(active.lease);
  assert.equal(result.action, "review");
  assert.ok(Buffer.byteLength(result.payload!) < 200_000);
  const parsed = JSON.parse(result.payload!);
  const diffOutput = parsed.outputs.find(
    (output: { name: string; text: string }) => output.name === "actual candidate diff",
  );
  assert.equal(diffOutput?.text, largeDiff, "Candidate diff must never be truncated or omitted");

  const oversizedDiff = unit.repeat(6000);
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedDiff)) > 200_000);
  inspectionOutputs = [{ name: "actual candidate diff", text: oversizedDiff }];
  await assert.rejects(advance(active.lease), /Review evidence exceeds bounded model context/);
});

test("authenticated owner can start ad-hoc and personal-schedule cycles without colliding with daily reports, while non-owners and shared channels are denied", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const owner = {
    authenticator: "basic",
    principalId: "owner",
    principalType: "user" as const,
    attributes: {},
  };
  const stranger = {
    authenticator: "basic",
    principalId: "stranger",
    principalType: "user" as const,
    attributes: {},
  };

  records.set(`analysis:${new Date().toISOString().slice(0, 10)}`, {
    id: "daily:fixture",
    date: new Date().toISOString().slice(0, 10),
    status: "no-findings",
    checks: [],
    findings: [],
  });

  const deniedContexts = [
    {
      toolName: "self-improvement__cycle",
      callId: "c1",
      session: { id: "s1", auth: { current: stranger, initiator: stranger } },
      conversation: { space: { type: "direct", visibility: "private" } },
    },
    {
      toolName: "self-improvement__cycle",
      callId: "c2",
      session: { id: "s2", auth: { current: owner, initiator: owner } },
      conversation: { space: { type: "shared", visibility: "public" } },
    },
    {
      toolName: "self-improvement__cycle",
      callId: "c3",
      session: { id: "s3", auth: { current: owner, initiator: stranger } },
      conversation: { space: { type: "direct", visibility: "private" } },
    },
    {
      toolName: "self-improvement__cycle",
      callId: "c4",
      session: { id: "s4", auth: { current: owner, initiator: owner } },
      conversation: { space: undefined },
    },
  ];
  for (const denied of deniedContexts) {
    await assert.rejects(prepare(denied as never), /a caller the host authorizes/);
  }

  const dmResult = await prepare({
    toolName: "self-improvement__cycle",
    callId: "c5",
    session: { id: "owner-adhoc-1", auth: { current: owner, initiator: owner } },
    conversation: { space: { type: "direct", visibility: "private" } },
  } as never);
  assert.equal(dmResult.action, "done");
  assert.match(dmResult.report!.id, /^run:[^:]+:owner-adhoc-1-[0-9a-f]{12}$/);

  const personalScheduleResult = await prepare({
    toolName: "self-improvement__cycle",
    callId: "c6",
    session: {
      id: "owner-sched-1",
      auth: { current: owner, initiator: owner },
      schedule: { definition: "personal-workflows" },
    },
    conversation: {},
  } as never);
  assert.equal(personalScheduleResult.action, "done");
  assert.match(personalScheduleResult.report!.id, /^run:[^:]+:owner-sched-1-[0-9a-f]{12}$/);
});

test("a host authorize callback lets any caller it approves run a cycle over their chosen window in a shared thread", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const requests: { operation: string; principalId?: string; space?: unknown }[] = [];
  c.authorize = (request) => {
    requests.push({
      operation: request.operation,
      principalId: request.auth.current?.principalId,
      space: request.conversation?.space,
    });
    return request.auth.current?.principalId !== "blocked";
  };
  t.after(() => {
    delete c.authorize;
  });
  const person = (principalId: string) => ({
    authenticator: "slack",
    principalId,
    principalType: "user" as const,
    attributes: {},
  });
  const thread = { type: "shared", visibility: "private" };
  const request = (principalId: string, callId: string) =>
    ({
      toolName: "self-improvement__cycle",
      callId,
      session: { id: "thread-1", auth: { current: person(principalId) } },
      conversation: { space: thread },
    }) as never;

  await assert.rejects(prepare(request("blocked", "b1")), /a caller the host authorizes/);
  await assert.rejects(prepare(request("anyone", "w1"), { hours: 0 }), /whole-hour window/);
  await assert.rejects(prepare(request("anyone", "w2"), { hours: 24 * 8 }), /whole-hour window/);

  readWindows.length = 0;
  const day = await prepare(request("anyone", "r1"));
  assert.equal(day.action, "done");
  assert.match(day.report!.id, /^run:[^:]+:thread-1-[0-9a-f]{12}$/);
  assert.equal(readWindows[0]!.to - readWindows[0]!.from, 24 * 3600);
  assert.deepEqual(day.report!.window, metadata.window);

  const week = await prepare(request("someone-else", "r2"), { hours: 72 });
  assert.notEqual(week.report!.id, day.report!.id);
  assert.equal(readWindows[1]!.to - readWindows[1]!.from, 72 * 3600);
  assert.deepEqual(
    requests.map((r) => [r.operation, r.principalId, r.space]),
    [
      ["cycle", "blocked", thread],
      ["cycle", "anyone", thread],
      ["cycle", "anyone", thread],
      ["cycle", "anyone", thread],
      ["cycle", "someone-else", thread],
    ],
  );
});

test("a requested cycle records its requester so only that person's delegated sessions can continue it", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  observationWindow = {
    complete: false,
    values: [
      observation(1, { target: "search", outcome: "failed" }),
      observation(2, { target: "search", outcome: "failed" }),
    ],
  };
  c.authorize = () => true;
  t.after(() => {
    delete c.authorize;
  });
  const { authorizedPrincipal, requesterKey } = await import("../../extension/lib/delegation.js");
  const requester = {
    authenticator: "slack",
    principalId: "requester",
    principalType: "user" as const,
    attributes: {},
  };
  const other = { ...requester, principalId: "other" };
  const started = await prepare({
    toolName: "self-improvement__cycle",
    callId: "r",
    session: { id: "thread-2", auth: { current: requester } },
    conversation: { space: { type: "shared", visibility: "public" } },
  } as never);
  assert.equal(started.action, "analyze");
  assert.equal(active.experiment!.requester, requesterKey(c, requester));
  assert.ok(!JSON.stringify(active.experiment).includes("slack"));
  assert.equal(authorizedPrincipal(c, { current: requester }, active.experiment), true);
  assert.equal(authorizedPrincipal(c, { current: other }, active.experiment), false);
  assert.equal(
    authorizedPrincipal(c, { current: requester, steeredBy: [other] }, active.experiment),
    false,
  );
  assert.deepEqual(active.experiment!.window, metadata.window);
  const final = await finish(active.lease);
  assert.deepEqual(final.window, metadata.window);
  assert.equal(
    authorizedPrincipal(
      c,
      {
        current: {
          authenticator: "app",
          principalId: "eve:app",
          principalType: "runtime",
          attributes: {},
        },
      },
      active.experiment,
    ),
    false,
  );
});

test("status follows the host authorize callback when configured", async (t) => {
  reset(experiment());
  const status = (await import("../../extension/tools/status.js")).default;
  c.authorize = (request) =>
    request.operation === "status" && request.auth.current?.principalId === "member";
  t.after(() => {
    delete c.authorize;
  });
  const context = (principalId: string) =>
    ({
      session: {
        auth: {
          current: { authenticator: "slack", principalId, principalType: "user", attributes: {} },
        },
      },
      conversation: { space: { type: "shared", visibility: "public" } },
    }) as never;
  const result = await status.execute!({}, context("member"));
  assert.ok(result && "active" in result);
  await assert.rejects(async () => status.execute!({}, context("visitor")), /did not authorize/);
});

test("another participant steering an authorized caller's turn cannot use cycle, status or doctor", async (t) => {
  reset(experiment());
  const status = (await import("../../extension/tools/status.js")).default;
  const { permitted } = await import("../../extension/lib/config.js");
  const { authorizeCycle } = await import("../../extension/lib/controller.js");
  const asked: string[] = [];
  c.authorize = (request) => {
    asked.push(request.operation);
    return request.auth.current?.principalId === "member";
  };
  t.after(() => {
    delete c.authorize;
  });
  const person = (principalId: string) => ({
    authenticator: "slack",
    principalId,
    principalType: "user" as const,
    attributes: {},
  });
  const turn = (steeredBy?: ReturnType<typeof person>[]) =>
    ({
      toolName: "self-improvement__cycle",
      callId: "steered",
      session: {
        id: "shared-thread",
        auth: steeredBy ? { current: person("member"), steeredBy } : { current: person("member") },
      },
      conversation: { space: { type: "shared", visibility: "public" } },
    }) as never;
  const steered = turn([person("visitor")]);
  await assert.rejects(async () => status.execute!({}, steered), /joined this turn/);
  await assert.rejects(authorizeCycle(steered), /their own turn/);
  assert.equal(await permitted(c, steered, "doctor"), false);
  assert.deepEqual(asked, []);
  const result = await status.execute!({}, turn());
  assert.ok(result && "active" in result);
  assert.deepEqual(asked, ["status"]);
});

test("the app schedule identity cannot start a cycle without host authorization", async () => {
  reset(experiment());
  active.experiment = null;
  await assert.rejects(
    prepare({
      toolName: "self-improvement__cycle",
      callId: "app",
      session: {
        id: "app-schedule",
        auth: {
          current: { authenticator: "app", principalId: "eve:app", principalType: "runtime" },
        },
        schedule: { definition: "self-improvement__daily" },
      },
    } as never),
    /a caller the host authorizes/,
  );
  assert.equal(records.get("cycle:last"), undefined);
});

test("host signals callback merges validated findings and degrades cleanly when it fails", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const originalSignals = c.signals;
  try {
    c.signals = async () => [
      {
        id: "thumbs-down-routing",
        target: "router",
        metric: "correction",
        count: 6,
        samples: 12,
        principals: 4,
        summary: "6 thumbs-down routing ratings from host feedback table",
      },
    ];
    const result = await prepare({
      ...ctx,
      session: { ...ctx.session, id: "signals-run-1" },
    } as never);
    assert.equal(result.action, "analyze");
    assert.equal(active.experiment!.finding.id, "thumbs-down-routing");
    assert.equal(active.experiment!.finding.target, "router");

    reset(experiment());
    active.experiment = null;
    c.signals = async () => {
      throw new Error("DB unreachable");
    };
    const degraded = await prepare({
      ...ctx,
      session: { ...ctx.session, id: "signals-run-2" },
    } as never);
    assert.equal(degraded.action, "done");
    assert.ok(
      degraded.report!.checks.some(
        (check) => check.name === "host signals" && check.status === "unavailable",
      ),
    );
  } finally {
    c.signals = originalSignals;
  }
});

test("a selected finding carries its pseudonymous breakdown into the ledger and analyst payload", async (t) => {
  reset(experiment());
  active.experiment = null;
  const now = Date.now();
  observationWindow = {
    complete: true,
    values: [
      ...[0, 1, 2].map((i) =>
        observation(i, {
          at: now - 1000 + i,
          session: "s",
          turn: "t",
          target: "git__gh",
          outcome: "completed",
          degraded: true,
          attributes: { subcommand: "pr checks", exitCode: 8 },
        }),
      ),
      observation(3, {
        at: now - 900,
        session: "s",
        turn: "t",
        target: "git__gh",
        outcome: "failed",
        error: { code: "ACCESS_DENIED" },
      }),
      observation(4, { at: now - 800, session: "s", turn: "t", target: "git__gh" }),
      observation(5, { at: now - 700, session: "s", turn: "t", kind: "turn", target: "agent" }),
      observation(6, { at: now - 600, kind: "gap", target: "telemetry", count: 4 }),
      ...[7, 8].map((i) =>
        observation(i, {
          at: now - 500 + i,
          target: "bash",
          degraded: true,
          attributes: { failure: "rg:other", exitCode: 1, errorTextMissing: true },
        }),
      ),
    ],
  };
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const result = await prepare(ctx);
  assert.equal(result.action, "analyze");
  const e = active.experiment!;
  assert.equal(e.finding.target, "git__gh");
  assert.match(e.finding.summary, /4\/5 .*3 returned a failure result/);
  assert.equal(e.evidence?.failures, 4);
  assert.equal(e.evidence?.telemetryGaps, 4);
  assert.deepEqual(e.evidence?.errors[0], { key: "degraded:8", count: 3 });
  assert.equal(e.evidence?.attributes.subcommand?.[0]?.failures, 3);
  assert.equal(
    e.evidence?.recovery.recoveredInTurn,
    0,
    "a different successful request cannot explain four failures",
  );
  assert.deepEqual(e.evidence?.turnImpact, { completed: 1 });
  const payload = JSON.parse(result.payload!);
  assert.equal(payload.overview.tools[0].target, "git__gh");
  assert.match(
    payload.source.reasons.join(" "),
    /5 of 6 tool failures have no error category: 0 with an error shape, 2 without usable error text, 3 with neither signal recorded/,
  );
  assert.deepEqual(payload.overview.failureCoverage.groups[1], {
    target: "bash",
    signature: "rg:other",
    exitCode: 1,
    missingText: true,
    count: 2,
  });
  assert.match(payload.source.reasons.join(" "), /4 observation\(s\) could not be written/);
  assert.equal(payload.experiment.context, undefined);
  assert.equal(e.context?.overview.tools[0]?.target, "git__gh");
  const { analysisPayload } = await import("../../extension/lib/controller.js");
  assert.deepEqual(JSON.parse(analysisPayload(e)), payload);
});

test("recurring code evidence reaches coding and the report only gets aggregate counts", async (t) => {
  reset(experiment());
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const to = Math.floor(now / 1000) - 120;
  metadata.window = { from: to - 86400, to };
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const { classifyCall } = await import("../../extension/lib/classify.js");
  const failure = (i: number, status?: number) => {
    const { attributes, diagnostic } = classifyCall(c, {
      name: "search",
      delegated: false,
      outcome: "failed",
      output: { code: "PRIVATE_CODE", statusCode: status },
    });
    return observation(i, { outcome: "failed", attributes, diagnostic });
  };
  const current = [...[1, 2, 3, 4, 5].map((i) => failure(i)), failure(6, 429), failure(7, 429)];
  let reads = 0;
  t.mock.method(db, "observations", async () => ({
    complete: true,
    values: reads++ ? [11, 12, 13].map((i) => failure(i, 429)) : current,
  }));
  const action = await prepare(ctx);
  assert.equal(action.action, "analyze");
  const { experiment: analysis } = JSON.parse(action.payload!);
  assert.equal(analysis.evidence.failureCase.candidate.category, "rate_limit");
  assert.equal(analysis.failureCoverage.learning.candidates, 1);
  assert.equal(analysis.failureCoverage.uncategorized, 5);
  const next = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: analysis.finding.id,
      hypothesis: "Ambiguous responses lack a normalized status.",
      change: "Preserve a status if available.",
      paths: ["agent/tools/search.ts"],
      regression: "Check the status and the ambiguous control.",
    }),
  );
  assert.equal(next.action, "code");
  assert.deepEqual(JSON.parse(next.payload!).evidence.failureCase, analysis.evidence.failureCase);
  const summary = await finish(action.lease);
  assert.equal(summary.failureCoverage?.learning?.candidates, 1);
  assert.ok(!JSON.stringify(summary).includes("EXAMPLE_CODE"));
  for (const payload of [action.payload!, next.payload!, JSON.stringify(summary)]) {
    assert.ok(!payload.includes("PRIVATE_CODE"));
    assert.ok(!payload.includes(current[0].diagnostic!.key));
  }
});

test("a learned association stays proposal-only even with shipping enabled", async (t) => {
  const { describeFinding } = await import("../../extension/lib/analyze.js");
  const e = experiment();
  e.finding.metric = "classification";
  e.evidence = {
    ...describeFinding(evidence(), e.finding),
    failureCase: {
      unknowns: 5,
      roots: 3,
      repeatedFailures: 1,
      recovered: 0,
      candidate: { category: "rate_limit", trainingRoots: 3, validationRoots: 2 },
    },
  };
  reset({
    ...e,
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    previewHead: HEAD,
    reviewedDigest: "reviewed",
  });
  c.policy.mode = "ship";
  previewChecks = [{ name: "exact preview", status: "passed", reason: "verified" }];
  inspectionChecks = [{ name: "ci", status: "passed", reason: "ok" }];
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  t.mock.method(Vercel.prototype, "deployment", async () => released().release!.baseline);
  assert.equal((await advance(active.lease)).action, "done");
  assert.equal(
    active.experiment?.status,
    "review",
    "an older preview stamp cannot substitute for a challenge",
  );
  assert.equal(active.experiment?.previewHead, undefined);
  assert.deepEqual(writes, []);
  const challenge = Array.from({ length: 22 }, (_, i) => ({
    id: `private-case-${i}`,
    before: i === 0 ? ("abstain" as const) : ("miss" as const),
  }));
  t.after(() => {
    delete c.verification.recovery;
  });
  c.verification.recovery = async () => ({
    used: [],
    challenge,
    regressions: [],
    evaluate: async () => ({
      base: BASE,
      head: HEAD,
      results: challenge.map((r) => ({
        id: r.id,
        after: r.before === "miss" ? ("solved" as const) : ("abstain" as const),
      })),
    }),
  });
  assert.equal((await advance(active.lease)).action, "done");
  assert.ok(!JSON.stringify(active.experiment?.recoveryRounds).includes("private-case"));
  assert.equal(active.experiment?.recoveryRounds?.[0]?.check.status, "passed");
  assert.equal(active.experiment?.status, "ready");
  assert.match(active.experiment?.reason ?? "", /human review/);
  assert.deepEqual(writes, []);
});

test("a classification gap survives a no-action decision as paired counts without error shapes in the report", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  observationWindow = {
    complete: true,
    values: Array.from({ length: 6 }, (_, i) =>
      observation(i, {
        outcome: "failed",
        error: { code: "CALL_FAILED" },
        classification: i === 0 ? "resolved" : "unresolved",
        attributes: i === 0 ? { errorCategory: "timeout" } : { errorShape: "private-shape" },
      }),
    ),
  };
  const action = await prepare(ctx);
  assert.equal(action.action, "analyze");
  const payload = JSON.parse(action.payload!);
  const { finding } = payload.experiment;
  assert.equal(finding.metric, "classification");
  assert.equal(payload.overview.failureCoverage.groups[0].count, 5);
  await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: finding.id,
      decision: "no-action",
      reason: "Cannot distinguish the remaining causes.",
    }),
  );
  const report = await finish(action.lease);
  assert.deepEqual(report.failureCoverage, {
    failures: 6,
    uncategorized: 5,
    comparison: { compared: 6, resolved: 1, changed: 0, unresolved: 5, lost: 0 },
    learning: {
      recurring: 1,
      candidates: 0,
      retried: 0,
      repeatedFailures: 0,
      recovered: 0,
      blocked: 0,
    },
  });
  assert.ok(!JSON.stringify(report).includes("private-shape"));
});

test("a coverage warning without a new experiment reports counts, not keyed fingerprints", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  observationWindow = {
    complete: true,
    values: Array.from({ length: 5 }, (_, i) =>
      observation(i, {
        target: `tool${i}`,
        outcome: "failed",
        error: { code: "CALL_FAILED" },
        attributes: { errorShape: "private-shape" },
      }),
    ),
  };
  const action = await prepare(ctx);
  assert.equal(action.action, "done");
  assert.equal(action.report?.failureCoverage?.uncategorized, 5);
  assert.ok(!JSON.stringify(action.report).includes("private-shape"));
});

test("the analyst can close a finding without inventing a change", async () => {
  reset({ ...experiment(), status: "analyzing", attempts: 0 });
  const result = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: "failure-fixture",
      decision: "no-action",
      reason: "Failures are expected pending-check exits",
    }),
  );
  assert.equal(result.action, "done");
  assert.equal(active.experiment!.status, "rejected");
  assert.match(active.experiment!.reason!, /No change justified.*pending-check/);
  await assert.rejects(
    acceptAnalysis(
      active.lease,
      JSON.stringify({ findingId: "other", decision: "no-action", reason: "x" }),
    ),
  );
});

test("a malformed hypothesis does not put a finding on cooldown", async () => {
  const e = experiment();
  reset({ ...e, status: "analyzing", attempts: 0 });
  for (const reply of [
    {},
    { hypothesis: "Missing status", change: "Preserve it", regression: "" },
  ]) {
    await assert.rejects(
      acceptAnalysis(active.lease, JSON.stringify({ findingId: e.finding.id, ...reply })),
      /regression/,
    );
  }
  assert.equal(active.experiment!.status, "analyzing");
  assert.ok(!records.has(`investigation:${e.finding.id}`));
});

test("missing, invalid or forbidden planned files close the finding without a coding attempt", async (t) => {
  const previous = c.policy.maxFiles;
  c.policy.maxFiles = 2;
  t.after(() => {
    c.policy.maxFiles = previous;
  });
  const plan = {
    findingId: "failure-fixture",
    hypothesis: "The tool loses the provider status.",
    change: "Preserve the status.",
    regression: "Reproduce a synthetic timeout.",
  };
  for (const paths of [
    undefined,
    [],
    [null],
    ["   "],
    ["agent/*.ts"],
    ["C:/agent/source.ts"],
    [" .github/workflows/check.yml"],
    ["agent/a.ts", "agent/a.ts"],
    ["agent/a.ts", "agent/b.ts", "agent/c.ts"],
    ["../private.ts"],
    [".github/workflows/check.yml"],
  ]) {
    reset({ ...experiment(), status: "analyzing", attempts: 0 });
    const result = await acceptAnalysis(active.lease, JSON.stringify({ ...plan, paths }));
    assert.equal(result.action, "done", JSON.stringify(paths) ?? "missing paths");
    assert.equal(active.experiment!.attempts, 0);
    const report = await finish(active.lease);
    assert.equal(report.status, "rejected");
    assert.match(report.experiment!.reason!, /path|file/i);
  }
});

test("a long no-action reason is accepted and stored truncated", async () => {
  reset({ ...experiment(), status: "analyzing", attempts: 0 });
  const result = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: "failure-fixture",
      decision: "no-action",
      reason: "evidence ".repeat(1000),
    }),
  );
  assert.equal(result.action, "done");
  assert.equal(active.experiment!.status, "rejected");
  assert.ok(
    active.experiment!.reason!.length <= 4000 + "No change justified by the evidence: ".length,
  );
  reset({ ...experiment(), status: "analyzing", attempts: 0 });
  await assert.rejects(
    acceptAnalysis(
      active.lease,
      JSON.stringify({ findingId: "failure-fixture", decision: "no-action", reason: "" }),
    ),
    /no-action decision needs findingId and a non-empty reason/,
  );
});

test("recurring transcript patterns reach the analyst and report without counting as explicit feedback", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const turn = (index: number, transcript: string, principal = `PRIVATE-${index}`) => ({
    ...observation(index, { kind: "turn", target: "agent", outcome: "completed", principal }),
    transcript,
  });
  const { pseudonym } = await import("../../extension/lib/observe.js");
  const values = [
    turn(1, "ignored_constraint"),
    turn(2, "ignored_constraint"),
    turn(3, "ignored_constraint"),
    { ...turn(1, "ignored_constraint"), turn: "retry" },
    turn(4, "none"),
    turn(5, "unavailable"),
    ...[6, 7, 8].map((i) => turn(i, "excessive_detail", "PRIVATE-one")),
    { ...turn(9, "ignored_constraint"), session: pseudonym(c, ctx.session.id) },
    turn(10, "PRIVATE injected label"),
  ];
  observationWindow = { complete: true, values };
  try {
    c.telemetry.transcripts = { model: "fixture/reviewer", sampleRate: 1 };
    const action = await prepare(ctx);
    assert.equal(action.action, "analyze");
    const payload = JSON.parse(action.payload!);
    const { finding, transcripts } = payload.experiment;
    assert.equal(finding.target, "transcript:ignored_constraint");
    assert.equal(finding.metric, "friction");
    assert.deepEqual([finding.count, finding.samples, finding.principals], [3, 7, 3]);
    assert.deepEqual(transcripts.patterns, [finding]);
    assert.deepEqual(
      [transcripts.completed, transcripts.reviewed, transcripts.unavailable],
      [10, 8, 2],
    );
    assert.deepEqual(payload.overview.feedback, {});
    assert.ok(!action.payload!.includes("PRIVATE"));
    assert.ok(!action.payload!.includes("excessive_detail"));
    assert.deepEqual((await finish(action.lease)).transcripts, transcripts);
  } finally {
    c.telemetry.transcripts = undefined;
  }
});

test("trace insights add findings and travel with the experiment when trace reading is on", async (t) => {
  reset(experiment());
  active.experiment = null;
  c.telemetry.traces = { maxRuns: 10, concurrency: 2 };
  traceInsights = {
    window: { from: 1, to: 2 },
    coverage: {
      runs: 4,
      requested: 4,
      read: 3,
      unavailable: 1,
      failed: 0,
      contentOmitted: 0,
      truncated: false,
      reasons: [],
    },
    runs: { byStatus: {}, byTrigger: {}, byModel: {}, byFrameworkVersion: {}, byCommit: [] },
    turns: {
      total: 9,
      byStatus: {},
      errorCodes: [],
      finishReasons: { length: 4 },
      principals: {},
      sessionLimitContinuations: 0,
      humanInputRequests: 0,
    },
    tools: [],
    decisions: {},
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      cacheHitRatio: 0,
    },
  };
  metadata = {
    ...evidence(),
    runs: [
      { id: "user-run", status: "completed", scheduled: false, createdAt: 1 },
      { id: "nightly", status: "completed", scheduled: true, createdAt: 2 },
      {
        id: "cycle-run",
        sessionId: "cycle-root",
        status: "completed",
        scheduled: false,
        createdAt: 3,
      },
    ],
  };
  const list = t.mock.method(db, "list", async () => [
    { ...experiment(), rootSession: "cycle-root" },
  ]);
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  try {
    const result = await prepare(ctx);
    list.mock.restore();
    assert.deepEqual(
      tracedRuns.map((run) => run.id),
      ["user-run"],
    );
    assert.equal(result.action, "analyze");
    assert.equal(active.experiment!.finding.target, "model-output-limit");
    assert.equal(active.experiment!.traces?.coverage.read, 3);
    const payload = JSON.parse(result.payload!);
    assert.match(payload.source.checks[0].reason, /Read 3 of 4 runs' traces/);
    traceInsights = new Error("PRIVATE provider failure");
    reset(experiment());
    active.experiment = null;
    const quiet = await prepare(ctx);
    assert.equal(quiet.action, "done");
    const check = quiet.report!.checks.find((entry) => entry.name === "Agent Runs traces");
    assert.equal(check?.status, "unavailable");
    assert.ok(!JSON.stringify(quiet.report).includes("PRIVATE"));
  } finally {
    c.telemetry.traces = undefined;
    traceInsights = undefined;
  }
});

test("resuming in another session keeps earlier cycle roots excluded from evidence", async (t) => {
  reset({ ...experiment(), status: "analyzing", rootSession: "old-root" });
  const resumed = await prepare(ctx);
  assert.equal(resumed.action, "analyze");
  assert.equal(active.experiment!.rootSession, "owner-run");
  assert.deepEqual(active.experiment!.previousRootSessions, ["old-root"]);

  const { pseudonym } = await import("../../extension/lib/observe.js");
  const past = { ...active.experiment! };
  reset(experiment());
  active.experiment = null;
  const now = Date.now();
  observationWindow = {
    complete: true,
    values: [0, 1, 2].map((i) =>
      observation(i, {
        at: now - 1000 + i,
        target: "bash",
        outcome: "failed",
        delegated: { parent: "p", root: pseudonym(c, "old-root") },
      }),
    ),
  };
  const list = t.mock.method(db, "list", async () => [past]);
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const result = await prepare(ctx);
  list.mock.restore();
  assert.equal(result.action, "done");
});

test("revert publication failure logs errorSummary and returns revert-blocked", async (t) => {
  reset({
    ...released(),
    status: "rolled-back",
    release: {
      ...released().release!,
      sha: "not-a-sha",
      rollback: { deployment: released().release!.baseline, checks: [] },
    },
  });
  const logged: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    logged.push(args);
  });
  const result = await advance(active.lease);
  assert.equal(result.action, "done");
  assert.equal(result.report?.status, "revert-blocked");
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0], [
    "[self-improvement] revert publication failed:",
    { error: "Error" },
  ]);
});

test("cycles can select an approved weekly problem without disclosing the private digest", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-24T12:00:00Z"));
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  reset(experiment());
  active.experiment = null;
  const from = Date.parse("2026-11-16T00:00:00Z") / 1000;
  records.set(`friction:${from}`, {
    window: { from, to: from + 604800 },
    status: "ready",
    people: 40,
    top: [
      { issue: "wrong_scope", people: 12, percent: 30 },
      { issue: "asked_again", people: 8, percent: 20 },
    ],
    discovery: [{ pattern: "repeat_request:action", people: 6 }],
    unlinked: [],
  });
  c.telemetry.friction = {
    include: () => true,
    authorize: () => false,
    shareWithCycles: ["asked_again"],
  };
  try {
    const prepared = await prepare(ctx);
    assert.equal(prepared.action, "analyze");
    const selected = active.experiment!.finding;
    assert.equal(selected.target, "friction:asked_again");
    assert.equal(selected.principals, 8);
    assert.equal(selected.samples, 40);
    assert.match(selected.summary, /2026-11-16/);
    assert.doesNotMatch(prepared.payload!, /wrong_scope|repeat_request/);
  } finally {
    c.telemetry.friction = undefined;
  }
});

test("a new experiment after a base change must defend the prior tool's wins even without a new inferred association", async (t) => {
  const { describeFinding } = await import("../../extension/lib/analyze.js");
  const e = experiment();
  e.finding.metric = "classification";
  e.evidence = {
    ...describeFinding(evidence(), e.finding),
    failureCase: {
      unknowns: 6,
      roots: 5,
      repeatedFailures: 2,
      recovered: 0,
      candidate: { category: "permission", trainingRoots: 3, validationRoots: 2 },
    },
  };
  reset({
    ...e,
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    reviewedDigest: "reviewed",
  });
  const laterHead = "d".repeat(40);
  previewChecks = [{ name: "exact preview", status: "passed", reason: "verified" }];
  inspectionChecks = [{ name: "ci", status: "passed", reason: "verified" }];
  t.after(() => {
    delete c.verification.recovery;
  });
  const roster = (prefix: string) =>
    Array.from({ length: 20 }, (_, i) => ({
      id: `private-${prefix}-${i}`,
      before: i === 0 ? ("abstain" as const) : ("miss" as const),
    }));
  const old = roster("one");
  const retained = old.map((r) => ({
    ...r,
    before: r.before === "miss" ? ("solved" as const) : r.before,
  }));
  let include = false,
    executed = 0;
  const history: string[][] = [];
  c.verification.recovery = async ({ baseline, head, previousHeads }) => {
    history.push([...previousHeads]);
    const challenge = head === HEAD ? old : roster("two");
    const regressions = include ? retained : [];
    return {
      used: [],
      challenge,
      regressions,
      evaluate: async () => {
        executed++;
        return {
          base: baseline,
          head,
          results: [...challenge, ...regressions].map((r) => ({
            id: r.id,
            after: r.before === "miss" ? ("solved" as const) : r.before,
          })),
        };
      },
    };
  };
  await advance(active.lease);
  assert.equal(active.experiment?.status, "ready");
  const former = active.experiment!;
  active.experiment = {
    ...experiment(),
    id: "other-experiment",
    base: MERGED,
    status: "review",
    finding: { ...e.finding, id: "different-diagnostic", metric: "failure" },
    candidate: { ...candidate(), base: MERGED, head: laterHead },
    verifiedHead: laterHead,
    reviewedDigest: "reviewed",
  };
  await advance(active.lease);
  assert.equal(active.experiment.status, "review");
  assert.equal(executed, 1, "missing prior regressions must fail before scoring");
  assert.equal(active.experiment.previewHead, undefined);
  include = true;
  await advance(active.lease);
  assert.equal(executed, 2);
  assert.equal(active.experiment.previewHead, laterHead);
  assert.deepEqual(history, [[], [HEAD], [HEAD]]);
  assert.ok(!JSON.stringify([...records.values()]).includes("private-"));
  active.experiment = former;
  await advance(active.lease);
  assert.equal(
    active.experiment.previewHead,
    undefined,
    "a stale experiment may not replace a newer commitment",
  );
  assert.equal(executed, 2);
  assert.deepEqual(writes, []);
});

test("a damaged tool checkpoint blocks release without discarding the original record or replaying", async () => {
  const { digest } = await import("../../extension/lib/config.js");
  reset({
    ...experiment(),
    status: "review",
    candidate: candidate(),
    verifiedHead: HEAD,
    previewHead: HEAD,
    reviewedDigest: "reviewed",
  });
  c.policy.mode = "ship";
  const key = `recovery:${digest(active.experiment!.finding.target)}`;
  const damaged = { head: HEAD, seal: "invalid", revision: "private-ledger", count: 0 };
  records.set(key, damaged);
  const outcome = await advance(active.lease);
  assert.equal(outcome.action, "done");
  assert.equal(active.experiment!.status, "blocked");
  assert.equal(active.experiment!.previewHead, undefined);
  assert.match(active.experiment!.reason!, /checkpoint/);
  assert.doesNotMatch(JSON.stringify(outcome), /private-ledger/);
  assert.deepEqual(records.get(key), damaged);
  assert.deepEqual(writes, []);
});

test("correction outcomes survive analysis but are withheld when evidence has a gap", async (t) => {
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  for (const incomplete of [false, true]) {
    reset(experiment());
    active.experiment = null;
    const values = [1, 2, 3].flatMap((i) => [
      observation(i, { target: "agent", kind: "turn", outcome: i === 2 ? "failed" : "completed" }),
      observation(i, {
        id: `report-${i}`,
        target: "agent",
        kind: "feedback",
        feedback: "correction",
        confidence: 1,
      }),
    ]);
    if (incomplete) values.push(observation(4, { kind: "gap", count: 1 }));
    observationWindow = { complete: true, values };
    const action = await prepare(ctx);
    assert.equal(action.action, "analyze");
    const expected = incomplete ? undefined : { completed: 2, failed: 1, cancelled: 0, unknown: 0 };
    assert.deepEqual(JSON.parse(action.payload!).experiment.correctionOutcomes, expected);
    assert.deepEqual((await finish(action.lease)).correctionOutcomes, expected);
  }
});

test("cycle reports keep correction outcomes separate from opt-in, person-weighted follow-up leads", async (t) => {
  reset(experiment());
  active.experiment = null;
  t.mock.method(GitHub.prototype, "main", async () => BASE);
  const reviewed = Array.from({ length: 21 }, (_, i) =>
    observation(i, {
      kind: "turn",
      target: "agent",
      principal: `PRIVATE-${i}`,
      transcript: "none",
      followUp: {
        contextual: i < 20,
        ...(i < 5 && { repair: { task: "deliver", response: "deferred" } }),
        ...(i < 4 && { limitation: "schedule" }),
      },
    }),
  );
  const reported = observation(2, {
    kind: "feedback",
    feedback: "failure",
    confidence: 1,
    principal: "PRIVATE-2",
    target: "agent",
  });
  observationWindow = {
    complete: true,
    values: [
      ...reviewed,
      reported,
      ...Array.from({ length: 10 }, (_, i) => ({
        ...reviewed[0],
        id: `repeat-${i}`,
        session: `more-${i}`,
      })),
    ],
  };
  try {
    c.telemetry.transcripts = {
      model: "fixture/reviewer",
      sampleRate: 1,
      includeFollowUps: () => true,
    };
    const action = await prepare(ctx);
    assert.equal(action.action, "done");
    assert.deepEqual(action.report?.correctionOutcomes, {
      completed: 1,
      failed: 0,
      cancelled: 0,
      unknown: 0,
    });
    assert.deepEqual(action.report?.transcripts?.followUps?.patterns, [
      { pattern: "repair:deliver:deferred", people: 5, measured: 20 },
    ]);
    assert.ok(!JSON.stringify(action.report).includes("PRIVATE"));
    assert.deepEqual(action.report?.findings, []);
  } finally {
    c.telemetry.transcripts = undefined;
  }
});

test("recently rejected correction findings cool down across bases so classification findings can run, and break out on a spike", async (t) => {
  const { digest } = await import("../../extension/lib/config.js");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(GitHub.prototype, "main", async () => MERGED);

  const makeWindow = (correctionCount: number, totalTurns: number) => {
    const turns = Array.from({ length: totalTurns }, (_, i) =>
      observation(i, {
        kind: "turn",
        target: "agent",
        session: `s-${i}`,
        turn: `t-${i}`,
        principal: `PRIVATE-p-${i % 4}`,
        revision: MERGED,
      }),
    );
    const feedbackObs = Array.from({ length: correctionCount }, (_, i) =>
      observation(100 + i, {
        kind: "feedback",
        target: "agent",
        session: `s-${i}`,
        turn: `t-${i}`,
        principal: `PRIVATE-p-${i % 4}`,
        feedback: "correction",
        confidence: 1,
      }),
    );
    const toolObs = Array.from({ length: 6 }, (_, i) =>
      observation(200 + i, {
        kind: "tool",
        target: "slack",
        session: `s-${i}`,
        turn: `t-${i}`,
        principal: `PRIVATE-p-${i % 4}`,
        outcome: "failed",
        error: { code: "CALL_FAILED" },
        attributes: { errorShape: "shape-unavailable", status: "unavailable" },
      }),
    );
    return [...turns, ...feedbackObs, ...toolObs];
  };

  reset(experiment());
  active.experiment = null;
  const correctionId = digest(["agent", "correction"]).slice(0, 24);
  records.set("experiment:prior-rejection", {
    ...experiment(),
    id: "prior-rejection",
    base: BASE,
    status: "rejected",
    createdAt: now - 12 * 3600 * 1000,
    updatedAt: now - 12 * 3600 * 1000,
    finding: {
      id: correctionId,
      target: "agent",
      metric: "correction",
      count: 4,
      samples: 40,
      principals: 4,
      summary: "4/40 corrected",
    },
  });
  observationWindow = { complete: true, values: makeWindow(4, 40) };
  const cooled = await prepare(ctx);
  assert.equal(cooled.action, "analyze");
  assert.equal(active.experiment!.finding.metric, "classification");
  assert.equal(active.experiment!.finding.target, "slack");

  reset(experiment());
  active.experiment = null;
  records.set("experiment:prior-rejection", {
    ...experiment(),
    id: "prior-rejection",
    base: BASE,
    status: "rejected",
    createdAt: now - 12 * 3600 * 1000,
    updatedAt: now - 12 * 3600 * 1000,
    finding: {
      id: correctionId,
      target: "agent",
      metric: "correction",
      count: 4,
      samples: 40,
      principals: 4,
      summary: "4/40 corrected",
    },
  });
  observationWindow = { complete: true, values: makeWindow(8, 40) };
  const spiked = await prepare({ ...ctx, callId: "spike" });
  assert.equal(spiked.action, "analyze");
  assert.equal(active.experiment!.finding.metric, "correction");
  const payload = JSON.parse(spiked.payload!);
  assert.equal(payload.experiment.evidence.correctionAttribution.turns, 8);
  assert.equal(payload.experiment.evidence.correctionAttribution.tools[0].target, "slack");
  assert.equal(payload.experiment.evidence.correctionAttribution.tools[0].failedTurns, 6);
  assert.equal(payload.experiment.evidence.correctionAttribution.revisions[0].corrections, 8);
  assert.ok(!spiked.payload!.includes("PRIVATE"));
});

test("no-action advances through the top-10 queue in the same cycle, records investigation memory, and skips declined findings on the next base", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  let currentBase = BASE;
  t.mock.method(GitHub.prototype, "main", async () => currentBase);

  const values = [
    ...Array.from({ length: 10 }, (_, i) =>
      observation(i, {
        kind: "turn",
        target: "agent",
        session: `s-${i}`,
        turn: `t-${i}`,
        principal: `p-${i % 4}`,
        revision: BASE,
      }),
    ),
    ...Array.from({ length: 4 }, (_, i) =>
      observation(100 + i, {
        kind: "feedback",
        target: "agent",
        session: `s-${i}`,
        turn: `t-${i}`,
        principal: `p-${i % 4}`,
        feedback: "correction",
        confidence: 1,
      }),
    ),
    ...Array.from({ length: 5 }, (_, i) =>
      observation(200 + i, {
        kind: "tool",
        target: "slack",
        session: `s-cls-${i}`,
        turn: `t-cls-${i}`,
        principal: `p-cls-${i}`,
        outcome: "failed",
        error: { code: "CALL_FAILED" },
        attributes: { errorShape: "shape-slack-unavailable", status: "unavailable" },
      }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      observation(300 + i, {
        kind: "tool",
        target: "git__gh",
        session: `s-gh-${i}`,
        turn: `t-gh-${i}`,
        principal: `p-gh-${i}`,
        outcome: "failed",
        attributes: { failure: "gh api:jq_parse", errorCategory: "jq_parse" },
      }),
    ),
  ];

  reset(experiment());
  active.experiment = null;
  observationWindow = { complete: true, values };
  const first = await prepare(ctx);
  assert.equal(first.action, "analyze");
  active.experiment!.coordinatorSession = "coord-session-1";
  const firstFinding = active.experiment!.finding;
  assert.equal(firstFinding.metric, "correction");
  assert.ok((active.experiment!.queue?.length ?? 0) >= 2);
  assert.equal(JSON.parse(first.payload!).experiment.queue, undefined);

  const second = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: firstFinding.id,
      decision: "no-action",
      reason: "Corrections do not cluster on one cause.",
    }),
  );
  assert.equal(second.action, "analyze");
  assert.equal(active.experiment!.coordinatorSession, "coord-session-1");
  const secondFinding = active.experiment!.finding;
  assert.equal(secondFinding.metric, "classification");
  assert.equal(secondFinding.target, "slack");
  assert.equal(active.experiment!.triage?.length, 1);
  assert.equal(active.experiment!.triage?.[0]?.finding.id, firstFinding.id);
  const firstRecord = records.get(`investigation:${firstFinding.id}`) as {
    lastOutcome: string;
    consecutiveRejections: number;
    createdAt: number;
    updatedAt: number;
  };
  assert.equal(firstRecord.lastOutcome, "no-action");
  assert.equal(firstRecord.consecutiveRejections, 1);
  assert.equal(firstRecord.createdAt, now);
  assert.equal(firstRecord.updatedAt, now);

  const protectedPaths = c.policy.protectedPaths;
  c.policy.protectedPaths = ["agent/telemetry/"];
  t.after(() => {
    c.policy.protectedPaths = protectedPaths;
  });
  const secondId = active.experiment!.id;
  const third = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: secondFinding.id,
      hypothesis: "Unavailable responses lose their failure category.",
      change: "Classify the unavailable status in telemetry.",
      paths: ["test/classify.ts", "agent/telemetry/classify.ts"],
      regression: "Check unavailable and unknown responses.",
    }),
  );
  assert.equal(third.action, "analyze");
  const thirdFinding = active.experiment!.finding;
  assert.equal(thirdFinding.metric, "failure");
  assert.equal(thirdFinding.target, "git__gh");
  assert.equal(active.experiment!.triage?.length, 2);
  const skipped = records.get(`experiment:${secondId}`) as Experiment;
  assert.equal(skipped.status, "rejected");
  assert.equal(skipped.attempts, 0);
  const record = records.get(`investigation:${secondFinding.id}`) as InvestigationRecord;
  assert.equal(record.lastOutcome, "no-action");
  assert.match(record.lastReason!, /protected/i);

  const paths = ["app/api/issues/[id]/route.ts", "test/gh.ts"];
  const coding = await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: thirdFinding.id,
      hypothesis: "gh api calls pass invalid jq expressions.",
      change: "Validate or guide jq expressions before invoking gh api.",
      paths,
      regression: "Synthetic invalid jq expression is rejected cleanly.",
    }),
  );
  assert.equal(coding.action, "code");
  assert.equal(active.experiment!.attempts, 1);
  assert.deepEqual(JSON.parse(coding.payload!).hypothesis.paths, paths);
  assert.equal(active.experiment!.queue, undefined);
  assert.equal(JSON.parse(coding.payload!).queue, undefined);
  const report = await finish(active.lease);
  assert.equal(report.triage?.length, 2);
  assert.equal(report.triage?.[1]?.reason, record.lastReason);
  assert.equal(report.findings.length, 3);

  currentBase = MERGED;
  const savedInvestigations = new Map(
    [...records].filter(([key]) => key.startsWith("investigation:")),
  );
  reset(experiment());
  for (const [key, value] of savedInvestigations) records.set(key, value);
  active.experiment = null;
  observationWindow = { complete: true, values };
  const nextCycle = await prepare({ ...ctx, callId: "next-base" });
  assert.equal(nextCycle.action, "analyze");
  assert.notEqual(active.experiment!.finding.id, firstFinding.id);
  assert.notEqual(active.experiment!.finding.id, secondFinding.id);
  assert.equal(active.experiment!.finding.target, "git__gh");
});

test("proposal preserves rejection streak so closing its PR advances cooldown to 4 days, and merging clears it", async (t) => {
  const { digest } = await import("../../extension/lib/config.js");
  const { isFindingCooledDown } = await import("../../extension/lib/analyze.js");
  const day = 86_400_000;
  let now = 10 * day;
  t.mock.method(Date, "now", () => now);
  const finding = {
    id: digest(["search", "failure"]).slice(0, 24),
    target: "search",
    metric: "failure" as const,
    count: 4,
    samples: 10,
    principals: 2,
    summary: "Four failures",
  };
  reset({
    ...experiment(),
    base: BASE,
    status: "analyzing",
    finding,
    attempts: 0,
  });
  await acceptAnalysis(
    active.lease,
    JSON.stringify({ findingId: finding.id, decision: "no-action", reason: "First decline" }),
  );
  let record = records.get(`investigation:${finding.id}`) as InvestigationRecord;
  assert.equal(record.consecutiveRejections, 1);
  assert.equal(record.totalInvestigations, 1);
  const initialCreatedAt = record.createdAt;

  now += 2 * day;
  active.lease.until = now + 60_000;
  active.experiment = {
    ...experiment(),
    base: HEAD,
    status: "analyzing",
    finding,
    attempts: 0,
  };
  await acceptAnalysis(
    active.lease,
    JSON.stringify({
      findingId: finding.id,
      hypothesis: "Fix retry bug",
      change: "Retry on transient error",
      paths: ["agent/tools/search.ts"],
      regression: "Check retry succeeds once",
    }),
  );
  record = records.get(`investigation:${finding.id}`) as InvestigationRecord;
  assert.equal(record.lastOutcome, "proposed");
  assert.equal(record.consecutiveRejections, 1);
  assert.equal(record.totalInvestigations, 2);
  assert.equal(record.createdAt, initialCreatedAt);
  assert.equal(record.updatedAt, now);

  active.experiment!.status = "review";
  active.experiment!.candidate = candidate();
  prState = { state: "closed", merged: false };
  await advance(active.lease);
  record = records.get(`investigation:${finding.id}`) as InvestigationRecord;
  assert.equal(record.lastOutcome, "rejected");
  assert.equal(record.consecutiveRejections, 2);
  assert.equal(record.totalInvestigations, 2);
  assert.equal(
    isFindingCooledDown(finding, [], MERGED, now + 3 * day, [record]),
    true,
    "second rejection after proposed PR cools down past day 3 (4-day backoff)",
  );

  now += 4 * day;
  active.lease.until = now + 60_000;
  active.experiment = {
    ...experiment(),
    base: MERGED,
    status: "review",
    finding,
    candidate: { ...candidate(), base: MERGED },
    verifiedHead: HEAD,
  };
  prState = { state: "closed", merged: true, head: { sha: HEAD }, merge_commit_sha: MERGED };
  t.mock.method(GitHub.prototype, "api", async (path: string) =>
    path.includes("/commits/")
      ? { commit: { verification: { verified: true } } }
      : { id: 1, full_name: "fixture/agent" },
  );
  await advance(active.lease);
  record = records.get(`investigation:${finding.id}`) as typeof record;
  assert.equal(record.lastOutcome, "merged");
  assert.equal(record.consecutiveRejections, 0);
});

test("storage failure during no-action handoff keeps the queue intact for retry without double-counting", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = {
    id: "finding-one",
    target: "tool_a",
    metric: "failure" as const,
    count: 3,
    samples: 10,
    principals: 2,
    summary: "First",
  };
  const second = {
    id: "finding-two",
    target: "tool_b",
    metric: "failure" as const,
    count: 2,
    samples: 10,
    principals: 2,
    summary: "Second",
  };
  reset({
    ...experiment(),
    base: BASE,
    status: "analyzing",
    finding: first,
    queue: [{ finding: second }],
    context: {
      source: {
        window: { from: 1, to: 2 },
        complete: true,
        observationsComplete: true,
        reasons: [],
        checks: [],
      },
      overview: {
        window: { from: 1, to: 2 },
        tools: [],
        turns: {},
        rejectedCalls: 0,
        feedback: {},
        runs: {},
        telemetryGaps: 0,
      },
      otherFindings: [second],
      history: [],
    },
    attempts: 0,
  });
  const originalPut = db.put.bind(db);
  const originalSave = db.save.bind(db);
  const saveMock = t.mock.method(db, "save", async () => {
    throw new Error("Transient save error");
  });
  await assert.rejects(
    acceptAnalysis(
      active.lease,
      JSON.stringify({ findingId: first.id, decision: "no-action", reason: "Skip first" }),
    ),
    /Transient save error/,
  );
  assert.equal(active.experiment!.status, "analyzing");
  assert.equal(active.experiment!.queue?.length, 1);
  assert.ok(active.experiment!.context);
  assert.equal(records.get(`experiment:${first.id}`), undefined);
  assert.equal(records.get(`investigation:${first.id}`), undefined);

  saveMock.mock.restore();
  db.save = originalSave;
  const putMock = t.mock.method(db, "put", async (key: string, value: unknown) => {
    if (key.startsWith("investigation:") || key === `experiment:${first.id}`)
      throw new Error("Transient post-handoff error");
    return originalPut(key, value);
  });
  const resumed = await acceptAnalysis(
    active.lease,
    JSON.stringify({ findingId: first.id, decision: "no-action", reason: "Skip first" }),
  );
  putMock.mock.restore();
  assert.equal(resumed.action, "analyze");
  assert.equal(active.experiment!.finding.id, second.id);
  assert.equal(active.experiment!.triage?.[0]?.finding.id, first.id);
  assert.equal(active.experiment!.triage?.[0]?.outcome, "no-action");
  const { isFindingCooledDown } = await import("../../extension/lib/analyze.js");
  assert.equal(
    isFindingCooledDown(first, [active.experiment!], MERGED, now + 3600_000, []),
    true,
    "committed triage record keeps the declined finding cooled down even if post-handoff puts fail",
  );
});
