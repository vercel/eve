import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FIXTURE_MODEL_VERSION, fixtureModelVersion, harnessProvenance } from "./test-fixtures.mjs";

import { app, jobResultSchema } from "../src/app.ts";
import { createResultStore, entryDirectory } from "../src/core/result-store.ts";
import { LocalJobBackend } from "../src/execution/local.ts";
import { exitReason, run, shouldPublish, validateConfig } from "./action-runner.mjs";

const revision = "a".repeat(40);
const otherRevision = "c".repeat(40);
const input = {
  harness: "eve",
  agentRef: revision,
  agentRepository: "example/agents",
  agentPaths: '["agent"]',
  model: "consumer/model",
  dataset: "terminal-bench-2.0",
  task: "fix-git",
  attempts: "2",
  output: "results",
  runnerRevision: revision,
};
const githubEnv = {
  EVE_BENCH_BLOB_READ_WRITE_TOKEN: "SECRET_BLOB_TOKEN",
  GITHUB_REPOSITORY: "example/agents",
  GITHUB_RUN_ID: "77",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_REF: "refs/pull/1/merge",
};

function result(harness = "eve", reward = 1, sourceRevision = revision) {
  return {
    job: "candidate",
    harness,
    model: input.model,
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    trials: [1, 2].map((attempt) => ({
      task: "fix-git",
      attempt,
      harness,
      model: input.model,
      reward,
      agent: { status: "completed", exitCode: 0, durationMs: 20 },
      verifier: { status: "completed", exitCode: 0, durationMs: 1 },
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
    })),
    summary: { tasks: 1, attempts: 2, resolved: reward === 1 ? 2 : 0, meanReward: reward },
    provenance: {
      runner: { repository: "example/bench", revision },
      source: { repository: "example/agents", revision: sourceRevision, path: "agent" },
      run: {
        repository: "example/agents",
        id: "12",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/12",
      },
      execution: {
        attempts: 2,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      modelVersion: { ...FIXTURE_MODEL_VERSION, id: input.model },
      ...harnessProvenance(harness, sourceRevision),
      verifiers: { "fix-git": "sha256:fixture" },
    },
  };
}
function entry(harness, overrides = {}) {
  return {
    schemaVersion: "1",
    repository: "example/agents",
    harness,
    model: input.model,
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    source: { revision: otherRevision, path: "agent" },
    run: {
      id: "12",
      attempt: 1,
      url: "https://github.com/example/agents/actions/runs/12",
      event: "push",
      ref: "refs/heads/main",
    },
    runnerRevision: revision,
    task: null,
    attempts: 2,
    publishedAt: "2026-02-01T00:00:00.000Z",
    resultUrl: "pending",
    ...overrides,
  };
}

class FakeBlobClient {
  objects = new Map();
  writes = [];
  reads = [];
  failWrites = false;

  url(pathname) {
    return `https://store.test/${pathname}`;
  }

  async *list(prefix) {
    for (const [pathname, body] of [...this.objects].sort()) {
      if (pathname.startsWith(prefix))
        yield { pathname, url: this.url(pathname), size: Buffer.byteLength(body) };
    }
  }

  // Mimics the SDK: a listed URL resolves; a raw pathname containing escapes is re-encoded and misses.
  async get(urlOrPathname, maxBytes) {
    this.reads.push(urlOrPathname);
    const pathname = urlOrPathname.startsWith("https://store.test/")
      ? urlOrPathname.slice("https://store.test/".length)
      : /[%~]/u.test(urlOrPathname)
        ? undefined
        : urlOrPathname;
    const body = pathname === undefined ? undefined : this.objects.get(pathname);
    if (body === undefined) return undefined;
    const bytes = Buffer.from(body);
    if (bytes.byteLength > maxBytes) throw new Error("too large");
    return bytes;
  }

  async put(pathname, body) {
    if (this.failWrites)
      throw new Error("PRIVATE_PROVIDER_MESSAGE https://store.test/?token=SECRET_BLOB_TOKEN");
    if (this.objects.has(pathname)) throw new Error("exists");
    this.objects.set(pathname, body);
    this.writes.push(pathname);
    return { url: this.url(pathname) };
  }
}

function fakeStore(seed = []) {
  const client = new FakeBlobClient();
  const store = createResultStore(client, {
    parseResult: (value) => {
      const parsed = jobResultSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
  });
  for (const [meta, saved] of seed) {
    client.objects.set(
      `${entryDirectory(meta)}result.json`,
      typeof saved === "string" ? saved : JSON.stringify(saved),
    );
    client.objects.set(`${entryDirectory(meta)}entry.json`, JSON.stringify(meta));
  }
  return { client, store };
}

/** A second run's store over the objects an earlier run left behind. */
function storeOver(client) {
  return {
    client,
    store: createResultStore(client, {
      parseResult: (value) => {
        const parsed = jobResultSchema.safeParse(value);
        return parsed.success ? parsed.data : undefined;
      },
    }),
  };
}

async function fixture(
  t,
  seed,
  { candidate = result(), extra = {}, env = githubEnv, prepare = () => {}, client: shared } = {},
) {
  const workspace = await mkdtemp(join(tmpdir(), "eve-store-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { client, store } = shared ? storeOver(shared) : fakeStore(seed);
  prepare(store);
  const before = new Map(client.objects);
  const starts = [];
  const backend = {
    async start(request) {
      starts.push(request);
    },
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result() {
      return candidate;
    },
    async cancel() {
      return true;
    },
  };
  const referenceStart = t.mock.method(LocalJobBackend.prototype, "start", async () => {
    assert.fail("stored results must never execute");
  });
  let error = null,
    report;
  try {
    report = await run(validateConfig({ ...input, ...extra }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env,
    });
  } catch (caught) {
    error = caught;
    report = JSON.parse(await readFile(join(workspace, "results/report.json"), "utf8"));
  }
  assert.equal(referenceStart.mock.callCount(), 0);
  assert.equal(starts.length, 1, "only the consumer harness executes");
  assert.equal(starts[0].harness, extra.harness ?? input.harness);
  for (const [pathname, body] of before)
    assert.equal(client.objects.get(pathname), body, "stored inputs stay read-only");
  const markdown = await readFile(join(workspace, "results/report.md"), "utf8");
  const published = JSON.stringify(report) + markdown;
  assert.ok(!published.includes(workspace));
  assert.doesNotMatch(published, /SECRET_BLOB_TOKEN|PRIVATE_|SyntaxError|ENOENT|ZodError/u);
  if (!error)
    assert.deepEqual(
      JSON.parse(await readFile(join(workspace, "results/report.json"), "utf8")),
      report,
    );
  return { report, workspace, markdown, client, error };
}

test("publish mode is validated and auto publishes only on trusted events", () => {
  assert.equal(validateConfig(input).publish, "auto");
  assert.equal(validateConfig({ ...input, publish: "" }).publish, "auto");
  assert.equal(validateConfig({ ...input, publish: "false" }).publish, "false");
  assert.throws(
    () => validateConfig({ ...input, publish: "yes" }),
    /publish must be auto, true, or false/u,
  );
  for (const event of ["push", "workflow_dispatch", "schedule"])
    assert.equal(shouldPublish("auto", event), true, event);
  for (const event of ["pull_request", "issue_comment", undefined])
    assert.equal(shouldPublish("auto", event), false, String(event));
  assert.equal(shouldPublish("true", "pull_request"), true);
  assert.equal(shouldPublish("false", "push"), false);
});

test("run resolves a stored baseline and references, compares through jobs.compare, and copies inputs by harness", async (t) => {
  const codex = result("codex", 0),
    pi = result("pi", 0.5),
    baseline = result("eve", 0, otherRevision);
  const { report, markdown, workspace } = await fixture(t, [
    [entry("eve"), baseline],
    [entry("codex"), codex],
    [entry("pi", { publishedAt: "2026-02-03T00:00:00.000Z" }), pi],
  ]);
  assert.equal(report.status, "comparable");
  assert.equal(report.mode, "baseline-and-harness-comparison");
  assert.equal(report.manifest.mode, "baseline-and-harness-comparison");
  assert.deepEqual(report.manifest.modelVersion, { ...FIXTURE_MODEL_VERSION, id: input.model });
  assert.deepEqual(
    JSON.parse(await readFile(join(workspace, "results/jobs/eve/result.json"), "utf8")).provenance
      .modelVersion,
    report.manifest.modelVersion,
  );
  assert.equal(report.store.status, "resolved");
  assert.equal(report.store.baselines["eve"].source.revision, otherRevision);
  assert.deepEqual(
    report.store.references.map((reference) => reference.harness),
    ["codex", "pi"],
  );
  assert.deepEqual(report.assessments["eve"].deltas, [
    { task: "fix-git", base: 0, candidate: 1, delta: 1 },
  ]);
  assert.deepEqual(
    report.comparison.comparison,
    JSON.parse(await app.jobs.compare({ jobs: [result(), codex, pi], format: "json" })),
  );
  // The per-task tables show every column: live eve, store references, and its baseline.
  assert.match(
    markdown,
    new RegExp(
      `\\| Task \\| eve@${revision.slice(0, 7)} \\| codex \\(store\\) \\| pi \\(store\\) \\| eve@${otherRevision.slice(0, 7)} \\|`,
      "u",
    ),
  );
  // Only the live column is ranked; store references are named, and the baseline is compared with eve alone.
  assert.match(
    markdown,
    new RegExp(
      "## Correctness\\n\\n\\| Harness \\| Position \\| Score \\| pass@2 \\| pass\\^2 \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\(Current, Winner\\) \\| 1st \\| 2/2 \\(100%\\) \\| 100% \\| 100% \\| ±0 \\| — \\|\\n\\n_`codex \\(store\\)`, `pi \\(store\\)` are from an earlier run and not ranked_\\n\\n\\| Harness \\| Score \\| Own baseline \\| Baseline score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\| 2/2 \\(100%\\) \\| `eve@c{7}` \\| 0/2 \\(0%\\) \\| \\+100% \\| — \\|\\n\\n_Own baseline: the same harness's stored result from earlier run\\(s\\), paired by task and never ranked_",
      "u",
    ),
  );
  const comment = await readFile(join(workspace, "results/comment.md"), "utf8");
  assert.match(
    comment,
    new RegExp(
      `\\| \`consumer/model \\(released 2026-01-01\\)\` \\| \`terminal-bench@2.0\` \\| \`eve@a{7}\`, \`codex \\(store\\)\`, \`pi \\(store\\)\`, \`eve@c{7}\` \\| \\[Run\\]\\(https://github.com/example/agents/actions/runs/12\\) \\|`,
      "u",
    ),
  );
  assert.match(markdown, /\| Baseline \| Candidate \| Delta \|/u);
  assert.match(
    markdown,
    new RegExp(
      `- Baseline \\(eve\\): ${otherRevision} \\(\\[run\\]\\(https://github.com/example/agents/actions/runs/12\\)\\), published 2026-02-01T00:00:00.000Z`,
      "u",
    ),
  );
  assert.match(markdown, /- Reference codex: c{40} \(\[run\]/u);
  assert.match(markdown, /- Reference pi: .* published 2026-02-03T00:00:00.000Z/u);
  assert.match(markdown, /- codex \(store\): loaded \(candidate\)/u);
  assert.match(markdown, /- Published: no/u);
  assert.deepEqual(
    JSON.parse(await readFile(join(workspace, "results/jobs/baselines/eve/result.json"), "utf8")),
    baseline,
  );
  assert.deepEqual(
    JSON.parse(
      await readFile(join(workspace, "results/jobs/references/codex/result.json"), "utf8"),
    ),
    codex,
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(workspace, "results/jobs/references/pi/result.json"), "utf8")),
    pi,
  );
  assert.equal(report.manifest.baselines["eve"].result, "jobs/baselines/eve/result.json");
  assert.deepEqual(
    report.manifest.references.map((reference) => reference.result),
    ["jobs/references/codex/result.json", "jobs/references/pi/result.json"],
  );
  assert.deepEqual(report.issues, []);
});

test("the store is resolved once per run and each stored result is read once for the report", async (t) => {
  let resolves = 0;
  const { report, client } = await fixture(
    t,
    [
      [entry("eve"), result("eve", 0, otherRevision)],
      [entry("codex"), result("codex")],
    ],
    {
      prepare: (store) => {
        const resolve = store.resolve;
        store.resolve = (input) => {
          resolves++;
          return resolve(input);
        };
      },
    },
  );
  assert.equal(report.status, "comparable");
  assert.equal(resolves, 1, "the header and the report share one resolution");
  // resolve validates each selected result once; the report downloads each once more into the artifact.
  assert.equal(client.reads.filter((url) => url.endsWith("result.json")).length, 4);
});

test("an empty store yields a candidate-only report that says none yet", async (t) => {
  const { report, markdown } = await fixture(t, []);
  assert.equal(report.status, "measured");
  assert.equal(report.manifest.mode, "measurement");
  assert.equal(report.store.status, "resolved");
  assert.equal(report.store.baselines["eve"], null);
  assert.deepEqual(report.store.references, []);
  assert.match(
    markdown,
    /## Result store\n\n- Baseline \(eve\): none yet\n- References: none yet\n- Published: no/u,
  );
  assert.equal(report.comparison, undefined);
  assert.deepEqual(report.issues, []);
});

test("a missing token is an explicit candidate-only note, never a failure", async (t) => {
  const { report, markdown } = await fixture(t, [[entry("codex"), result("codex")]], {
    env: { ...githubEnv, EVE_BENCH_BLOB_READ_WRITE_TOKEN: "" },
  });
  assert.equal(report.status, "measured");
  assert.equal(report.store.status, "unavailable");
  assert.match(
    report.issues.join("\n"),
    /result store is not configured \(EVE_BENCH_BLOB_READ_WRITE_TOKEN\); no stored baselines or references/u,
  );
  assert.match(markdown, /- Store: not configured; no stored baselines or references\./u);
});

test("a store query failure degrades to candidate-only with a fixed message", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-store-failed-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { store } = fakeStore();
  store.resolve = async () => {
    throw new Error("PRIVATE_PROVIDER https://store.test/?token=SECRET_BLOB_TOKEN");
  };
  const backend = {
    async start() {},
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result() {
      return result();
    },
    async cancel() {
      return true;
    },
  };
  const report = await run(validateConfig(input), {
    workspace,
    modelVersion: fixtureModelVersion,
    backend,
    store,
    env: githubEnv,
  });
  assert.equal(report.status, "measured");
  assert.equal(report.store.status, "failed");
  assert.deepEqual(report.issues, [
    "The result store could not be queried; no stored baselines or references were compared.",
  ]);
  const markdown = await readFile(join(workspace, "results/report.md"), "utf8");
  assert.match(
    markdown,
    /- Store: unavailable \(query failed\); no stored baselines or references\./u,
  );
  assert.doesNotMatch(JSON.stringify(report) + markdown, /SECRET_BLOB_TOKEN|PRIVATE_PROVIDER/u);
});

test("the newest same-revision entry is never the baseline and untrusted or single-task entries are ignored", async (t) => {
  const { report } = await fixture(t, [
    [
      entry("eve", {
        source: { revision, path: "agent" },
        publishedAt: "2026-03-01T00:00:00.000Z",
      }),
      result(),
    ],
    [
      entry("eve", {
        run: { ...entry("eve").run, event: "pull_request" },
        publishedAt: "2026-03-02T00:00:00.000Z",
      }),
      result("eve", 0, otherRevision),
    ],
    [
      entry("eve", { task: "fix-git", publishedAt: "2026-03-03T00:00:00.000Z" }),
      result("eve", 0, otherRevision),
    ],
    [entry("codex", { task: "fix-git" }), result("codex")],
  ]);
  assert.equal(report.status, "measured");
  assert.equal(report.store.baselines["eve"], null);
  assert.deepEqual(report.store.references, []);
});

test("a stale reference (different vcpus) is dropped with a note and a clean live run exits 0", async (t) => {
  const stale = result("codex");
  stale.provenance.execution.vcpus = 8;
  const { report, markdown, workspace } = await fixture(t, [
    [entry("codex", { publishedAt: "2026-03-01T00:00:00.000Z" }), stale],
    [
      entry("codex", {
        publishedAt: "2026-01-01T00:00:00.000Z",
        run: { ...entry("codex").run, id: "old" },
      }),
      result("codex"),
    ],
  ]);
  assert.equal(report.status, "measured");
  assert.equal(exitReason(report), null);
  assert.equal(
    report.store.references[0].publishedAt,
    "2026-03-01T00:00:00.000Z",
    "the newest entry is used, never an older compatible one",
  );
  assert.equal(report.comparison.compatible, true);
  assert.equal(report.comparison.comparison, null);
  assert.equal(report.comparison.references[0].status, "incompatible");
  assert.match(
    report.issues.join("\n"),
    /Reference codex not compared: .*execution\.vcpus mismatch/u,
  );
  assert.match(
    markdown,
    /- codex \(store\): incompatible \(candidate\), not compared: .*vcpus mismatch/u,
  );
  assert.doesNotMatch(markdown, /INCOMPATIBLE/u);
  assert.doesNotMatch(markdown, /codex \(store\) \|/u, "a dropped reference is not a column");
  const comment = await readFile(join(workspace, "results/comment.md"), "utf8");
  assert.doesNotMatch(comment, /Incompatible|INCOMPATIBLE/u);
  assert.match(comment, /- codex \(store\): incompatible \(candidate\), not compared/u);
});

test("a live-vs-live mismatch is still incompatible and fails the run", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-store-live-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { store } = fakeStore();
  const starts = [];
  const backend = {
    async start(request) {
      starts.push(request);
    },
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result(job) {
      const saved = result(starts.find((request) => request.job === job).harness);
      if (saved.harness === "codex") saved.provenance.execution.vcpus = 8;
      return saved;
    },
    async cancel() {
      return true;
    },
  };
  const report = await run(validateConfig({ ...input, harness: "eve,codex" }), {
    workspace,
    modelVersion: fixtureModelVersion,
    backend,
    store,
    env: githubEnv,
  });
  assert.equal(report.status, "incompatible");
  assert.match(exitReason(report), /exiting 1 because the run is incompatible/u);
  assert.match(
    await readFile(join(workspace, "results/report.md"), "utf8"),
    /INCOMPATIBLE: the live harnesses do not share controls/u,
  );
});

test("a mismatched stored baseline withholds deltas with a note and keeps the live verdict", async (t) => {
  const baseline = result("eve", 0, otherRevision);
  baseline.provenance.verifiers["fix-git"] = "sha256:other";
  const { report, markdown } = await fixture(t, [[entry("eve"), baseline]]);
  assert.equal(report.status, "measured");
  assert.equal(exitReason(report), null);
  assert.equal(report.assessments["eve"].deltas, null);
  assert.deepEqual(report.issues, ["eve baseline not compared: verifier identity differs"]);
  assert.match(markdown, /- Baseline \(eve\): c{40}/u);
  assert.match(
    markdown,
    /Baseline: c{40} \(\[baseline run\]\([^)]*\)\), not compared: its controls differ/u,
  );
  assert.doesNotMatch(markdown, /\| Baseline \| Candidate \| Delta \|/u);
});

test("a failed baseline download is a note, not a failed run", async (t) => {
  const { report } = await fixture(t, [[entry("eve"), result("eve", 0, otherRevision)]], {
    prepare: (store) => {
      store.findResult = async () => {
        throw new Error("PRIVATE_PROVIDER outage");
      };
    },
  });
  assert.equal(report.store.baselines["eve"].source.revision, otherRevision);
  assert.equal(report.status, "measured");
  assert.equal(exitReason(report), null);
  assert.deepEqual(report.issues, [
    "eve baseline not compared: The stored baseline result is invalid or could not be read.",
  ]);
});

test("a model none run compares with a model none baseline, which records no catalog release", async (t) => {
  const authored = (sourceRevision, reward) => {
    const saved = result("eve", reward, sourceRevision);
    saved.model = "none";
    for (const trial of saved.trials) trial.model = "none";
    delete saved.provenance.modelVersion;
    return saved;
  };
  const { report } = await fixture(
    t,
    [[entry("eve", { model: "none" }), authored(otherRevision, 0)]],
    {
      candidate: authored(revision, 1),
      extra: { model: "none" },
    },
  );
  assert.equal(report.store.baselines["eve"].source.revision, otherRevision);
  assert.equal(report.status, "comparable");
  assert.equal(exitReason(report), null);
  assert.deepEqual(report.assessments["eve"].deltas, [
    { task: "fix-git", base: 0, candidate: 1, delta: 1 },
  ]);
  assert.deepEqual(report.issues, []);
});

test("an eve run keeps harness eve, records its agent as contender, and gets a baseline after its first publish", async (t) => {
  const contender = "v2";
  const eveInput = { harness: "eve", eve: "1.5.0", contenders: "eve@head,eve@baseline" };
  const eveResult = (sourceRevision, reward) => ({
    ...result("eve", reward, sourceRevision),
    contender,
  });
  // A result published under the agent label (268a9c9) is not an eve lineage and never a reference.
  const legacy = { ...result(contender, 0, otherRevision) };
  const push = { ...githubEnv, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
  const first = await fixture(t, [[entry(contender), legacy]], {
    candidate: eveResult(otherRevision, 0),
    extra: { ...eveInput, agentRef: otherRevision },
    env: push,
  });
  assert.equal(first.report.status, "measured");
  assert.deepEqual(first.report.harnesses, ["eve"]);
  assert.equal(first.report.results.eve.harness, "eve");
  assert.equal(first.report.results.eve.contender, contender);
  assert.deepEqual(first.report.store.references, []);
  assert.match(first.report.store.published.eve.pathname, /\/consumer~2Fmodel\/eve\//u);
  assert.ok(first.markdown.includes("Contender: v2"));

  // The fixture selects one task; a full-dataset publish records task null, which baselines require.
  const entryPath = first.client.writes.find((pathname) => pathname.endsWith("entry.json"));
  first.client.objects.set(
    entryPath,
    JSON.stringify({ ...JSON.parse(first.client.objects.get(entryPath)), task: null }),
  );
  const second = await fixture(t, [], {
    client: first.client,
    candidate: eveResult(revision, 1),
    extra: eveInput,
  });
  assert.equal(second.report.status, "comparable");
  assert.equal(exitReason(second.report), null);
  assert.equal(second.report.store.baselines.eve.source.revision, otherRevision);
  assert.deepEqual(second.report.store.references, []);
  assert.deepEqual(second.report.assessments.eve.deltas, [
    { task: "fix-git", base: 0, candidate: 1, delta: 1 },
  ]);
  assert.deepEqual(second.report.issues, []);
  const comment = await readFile(join(second.workspace, "results/comment.md"), "utf8");
  assert.match(comment, /`eve@a{7}` \(Current, Winner\)/u);
  assert.doesNotMatch(comment, /not in this run/u);

  // Another contender shares the eve lineage but is never compared as its baseline.
  const other = await fixture(t, [], {
    client: second.client,
    candidate: { ...eveResult("d".repeat(40), 1), contender: "v3" },
    extra: { ...eveInput, agentRef: "d".repeat(40) },
  });
  assert.equal(other.report.status, "measured");
  assert.equal(exitReason(other.report), null);
  assert.match(other.report.issues.join("\n"), /eve baseline not compared: contender/u);
});

test("invalid newest stored results are skipped with a sanitized note and older valid ones are used", async (t) => {
  const { report } = await fixture(t, [
    [
      entry("codex", { publishedAt: "2026-03-01T00:00:00.000Z" }),
      "PRIVATE_REFERENCE_CONTENT not JSON",
    ],
    [
      entry("codex", {
        publishedAt: "2026-01-01T00:00:00.000Z",
        run: { ...entry("codex").run, id: "old" },
      }),
      result("codex"),
    ],
  ]);
  assert.equal(report.status, "comparable");
  assert.equal(report.store.references[0].publishedAt, "2026-01-01T00:00:00.000Z");
  assert.match(
    report.issues.join("\n"),
    /Skipped a codex store entry published 2026-03-01T00:00:00.000Z: stored result is invalid or could not be read\./u,
  );
});

test("stored results from another model release are skipped, never compared", async (t) => {
  const atRelease = (released) => {
    const saved = result("eve", 0, otherRevision);
    saved.provenance.modelVersion = { ...saved.provenance.modelVersion, released };
    return saved;
  };
  const unrecorded = result("eve", 0, otherRevision);
  delete unrecorded.provenance.modelVersion;
  const matching = result("eve", 0, otherRevision);
  const { report } = await fixture(t, [
    [
      entry("eve", {
        publishedAt: "2026-03-02T00:00:00.000Z",
        run: { ...entry("eve").run, id: "newer-release" },
      }),
      atRelease("2026-03-01"),
    ],
    [
      entry("eve", {
        publishedAt: "2026-03-01T00:00:00.000Z",
        run: { ...entry("eve").run, id: "unrecorded" },
      }),
      unrecorded,
    ],
    [
      entry("eve", {
        publishedAt: "2026-01-01T00:00:00.000Z",
        run: { ...entry("eve").run, id: "matching" },
      }),
      matching,
    ],
  ]);
  assert.equal(report.status, "comparable");
  assert.equal(report.store.baselines["eve"].publishedAt, "2026-01-01T00:00:00.000Z");
  const issues = report.issues.join("\n");
  assert.match(
    issues,
    /Skipped a eve store entry published 2026-03-02T00:00:00.000Z: it measured consumer\/model \(released 2026-03-01\), not consumer\/model \(released 2026-01-01\)\./u,
  );
  assert.match(
    issues,
    /Skipped a eve store entry published 2026-03-01T00:00:00.000Z: it measured consumer\/model with no recorded release, not consumer\/model \(released 2026-01-01\)\./u,
  );
});

test("auto publish stores result.json and entry.json on trusted events only", async (t) => {
  for (const [event, expected] of [
    ["push", true],
    ["workflow_dispatch", true],
    ["schedule", true],
    ["pull_request", false],
    ["issue_comment", false],
  ]) {
    await t.test(event, async (t) => {
      const { report, markdown, client } = await fixture(t, [], {
        env: { ...githubEnv, GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/heads/main" },
      });
      assert.equal(report.status, "measured");
      assert.equal(client.writes.length, expected ? 2 : 0);
      if (!expected) {
        assert.deepEqual(report.store.published, {});
        assert.match(markdown, /- Published: no/u);
        return;
      }
      assert.match(
        client.writes[0],
        /^results\/example\/agents\/terminal-bench@2\.0\/consumer~2Fmodel\/eve\/.*-77-1\/result\.json$/u,
      );
      assert.equal(client.writes[1], client.writes[0].replace(/result\.json$/u, "entry.json"));
      const stored = JSON.parse(client.objects.get(client.writes[1]));
      assert.equal(stored.schemaVersion, "1");
      assert.deepEqual(stored.source, { revision, path: "agent" });
      assert.deepEqual(stored.run, {
        id: "77",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/77",
        event,
        ref: "refs/heads/main",
      });
      assert.equal(stored.task, "fix-git");
      assert.equal(stored.attempts, 2);
      assert.equal(stored.runnerRevision, revision);
      assert.equal(stored.resultUrl, `https://store.test/${client.writes[0]}`);
      assert.deepEqual(JSON.parse(client.objects.get(client.writes[0])), result());
      assert.equal(report.store.published["eve"].pathname, client.writes[0]);
      assert.match(
        markdown,
        /- Published: eve → results\/example\/agents\/terminal-bench@2\.0\/consumer\\~2Fmodel\/eve\//u,
      );
    });
  }
});

test("explicit publish honours true and false and records the task selection", async (t) => {
  const forced = await fixture(t, [], { extra: { publish: "true" } });
  assert.equal(forced.client.writes.length, 2);
  assert.equal(JSON.parse(forced.client.objects.get(forced.client.writes[1])).task, "fix-git");
  const suppressed = await fixture(t, [], {
    extra: { publish: "false" },
    env: { ...githubEnv, GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(suppressed.client.writes.length, 0);
});

test("explicit publish failures fail the run after the report is written; auto failures only note", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-store-publish-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const backend = {
    async start() {},
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result() {
      return result();
    },
    async cancel() {
      return true;
    },
  };
  const { store, client } = fakeStore();
  client.failWrites = true;
  await assert.rejects(
    run(validateConfig({ ...input, publish: "true" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: githubEnv,
    }),
    (error) => {
      assert.equal(error.message, "Publishing the eve result to the result store failed.");
      return true;
    },
  );
  const written = await readFile(join(workspace, "results/report.md"), "utf8");
  assert.match(written, /Publishing the eve result to the result store failed\./u);
  assert.doesNotMatch(written, /SECRET_BLOB_TOKEN|PRIVATE_PROVIDER/u);
  const auto = await run(validateConfig(input), {
    workspace,
    modelVersion: fixtureModelVersion,
    backend,
    store,
    env: { ...githubEnv, GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(auto.status, "measured");
  assert.match(auto.issues.join("\n"), /Publishing the eve result to the result store failed\./u);
  await assert.rejects(
    run(validateConfig({ ...input, publish: "true" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: { ...githubEnv, EVE_BENCH_BLOB_READ_WRITE_TOKEN: "" },
    }),
    /Publishing was requested but EVE_BENCH_BLOB_READ_WRITE_TOKEN is not configured/u,
  );
  await assert.rejects(
    run(validateConfig({ ...input, publish: "true" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: { EVE_BENCH_BLOB_READ_WRITE_TOKEN: "x" },
    }),
    /Publishing requires GitHub Actions run metadata/u,
  );
});

test("incomplete candidates are not published even on trusted events", async (t) => {
  const incomplete = result();
  incomplete.trials[0].reward = null;
  const { report, client } = await fixture(t, [], {
    candidate: incomplete,
    env: { ...githubEnv, GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(report.status, "incomplete");
  assert.equal(client.writes.length, 0);
  assert.match(report.issues.join("\n"), /not published because its measurement is incomplete/u);
});

test("capable results capabilities validate inputs", async (t) => {
  const { store } = fakeStore([[entry("codex"), result("codex")]]);
  const { createApp } = await import("capable-kit");
  const { createDefinition, RunnerErrors } = await import("../src/app.ts");
  const local = createApp(createDefinition(new LocalJobBackend(), store));
  assert.equal(typeof local.results.publish, "function");
  const resolved = await local.results.resolve({
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: input.model,
    harness: "eve",
    candidateRevision: revision,
  });
  assert.equal(resolved.references[0].harness, "codex");
  const directory = await mkdtemp(join(tmpdir(), "eve-store-download-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const downloaded = await local.results.download({
    pathname: resolved.references[0].resultPathname,
    directory,
  });
  assert.deepEqual(downloaded.result, result("codex"));
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "result.json"), "utf8")),
    result("codex"),
  );
  for (const pathname of [
    "../etc/passwd",
    "results/../x/result.json",
    "other/result.json",
    "results/a/entry.json",
    "https://store.test/results/a/result.json",
  ]) {
    await assert.rejects(
      local.results.download({ pathname, directory }),
      (error) => RunnerErrors.INVALID_STORE_INPUT.is(error),
      pathname,
    );
  }
  await assert.rejects(
    local.results.download({ pathname: "results/missing/result.json", directory }),
    (error) => RunnerErrors.RESULT_STORE_FAILED.is(error),
  );
  await assert.rejects(
    local.results.publish({
      repository: "example/agents",
      source: { revision, path: "agent" },
      run: entry("x").run,
      runnerRevision: revision,
    }),
    (error) => RunnerErrors.INVALID_STORE_INPUT.is(error),
  );
  const unavailable = createApp(createDefinition(new LocalJobBackend()));
  const previous = process.env.EVE_BENCH_BLOB_READ_WRITE_TOKEN;
  delete process.env.EVE_BENCH_BLOB_READ_WRITE_TOKEN;
  try {
    await assert.rejects(
      unavailable.results.resolve({
        repository: "example/agents",
        dataset: { name: "terminal-bench", version: "2.0" },
        model: input.model,
        harness: "eve",
        candidateRevision: revision,
      }),
      (error) => RunnerErrors.RESULT_STORE_UNAVAILABLE.is(error),
    );
  } finally {
    if (previous !== undefined) process.env.EVE_BENCH_BLOB_READ_WRITE_TOKEN = previous;
  }
});

test("compatible stored runs for a pinned peer harness pool into a rolling multi-run baseline", async (t) => {
  const rev1 = "1".repeat(40);
  const rev2 = "2".repeat(40);
  const op1 = result("opencode", 0, rev1);
  op1.job = "ci-opencode-1";
  op1.provenance.run = { ...op1.provenance.run, id: "101" };
  const op2 = result("opencode", 1, rev2);
  op2.job = "ci-opencode-2";
  op2.provenance.run = { ...op2.provenance.run, id: "102" };
  const workspace = await mkdtemp(join(tmpdir(), "eve-pool-store-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { store } = fakeStore([
    [
      entry("opencode", {
        source: { revision: rev1, path: "agent" },
        run: { ...entry("opencode").run, id: "101" },
        publishedAt: "2026-02-01T00:00:00.000Z",
      }),
      op1,
    ],
    [
      entry("opencode", {
        source: { revision: rev2, path: "agent" },
        run: { ...entry("opencode").run, id: "102" },
        publishedAt: "2026-02-02T00:00:00.000Z",
      }),
      op2,
    ],
  ]);
  const live = { eve: result("eve", 1, revision), opencode: result("opencode", 1, revision) };
  const starts = [];
  const backend = {
    async start(req) {
      starts.push(req);
    },
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result(job) {
      return live[starts.find((req) => req.job === job).harness];
    },
    async cancel() {
      return true;
    },
  };
  const report = await run(validateConfig({ ...input, harness: "eve,opencode" }), {
    workspace,
    modelVersion: fixtureModelVersion,
    backend,
    store,
    env: githubEnv,
  });
  assert.equal(report.assessments.opencode.status, "comparable");
  assert.equal(report.assessments.opencode.baseline.trials.length, 4);
  assert.equal(report.assessments.opencode.baseline.provenance.pooledRuns.length, 2);
  const comment = await readFile(join(workspace, "results/comment.md"), "utf8");
  assert.match(
    comment,
    /\| `opencode` \| 2\/2 \(100%\) \| `opencode@2222222 \(2 runs\)` \| 2\/4 \(50%\) \| \+50% \| — \|/u,
  );
});

test("a peer-only run with repository and ref compares against stored baselines and publishes on schedule", async (t) => {
  const baselineResult = result("claude-code", 0, otherRevision);
  baselineResult.provenance.source = {
    repository: "example/agents",
    revision: otherRevision,
    path: ".",
  };
  baselineResult.provenance.subjectEve = {
    spec: `https://pkg.eve.dev/${otherRevision}/eve.tgz`,
  };
  const liveResult = result("claude-code", 1, revision);
  delete liveResult.provenance.source;
  liveResult.provenance.subjectEve = {
    spec: `https://pkg.eve.dev/${revision}/eve.tgz`,
  };
  const workspace = await mkdtemp(join(tmpdir(), "eve-peer-store-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { store, client } = fakeStore([
    [entry("claude-code", { source: { revision: otherRevision, path: "." } }), baselineResult],
  ]);
  const backend = {
    async start() {},
    async status() {
      return { state: "completed", done: 2, total: 2 };
    },
    async result() {
      return liveResult;
    },
    async cancel() {
      return true;
    },
  };
  const report = await run(
    validateConfig({
      ...input,
      harness: "claude-code",
      agentPaths: "",
      publish: "auto",
    }),
    {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: { ...githubEnv, GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main" },
    },
  );
  assert.equal(report.status, "comparable");
  assert.equal(report.assessments["claude-code"].status, "comparable");
  assert.deepEqual(report.assessments["claude-code"].deltas, [
    { task: "fix-git", base: 0, candidate: 1, delta: 1 },
  ]);
  assert.deepEqual(report.manifest.source, {
    repository: "example/agents",
    revision,
    path: ".",
  });
  assert.deepEqual(report.results["claude-code"].provenance.source, {
    repository: "example/agents",
    revision,
    path: ".",
  });
  assert.equal(client.writes.length, 2);
  assert.equal(report.store.published["claude-code"].pathname, client.writes[0]);
  const storedEntry = JSON.parse(client.objects.get(client.writes[1]));
  assert.deepEqual(storedEntry.source, { revision, path: "." });
});
