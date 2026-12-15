import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { FIXTURE_MODEL_VERSION, fixtureModelVersion, harnessProvenance } from "./test-fixtures.mjs";

import { app, jobResultSchema } from "../src/app.ts";
import { renderPerformanceDetails } from "../src/core/report.ts";
import { createResultStore, entryDirectory } from "../src/core/result-store.ts";
import { LOCAL_PASSTHROUGH, parseRunArgs } from "../bin/run.mjs";
import { route } from "../bin/eve-bench.mjs";
import {
  buildManifest,
  exitReason,
  harnessRequest,
  mergeStatuses,
  parseContenders,
  parseHarnesses,
  renderHeader,
  renderProgress,
  run,
  sandboxBackendOptions,
  trialName,
  usesAgentSource,
  validateConfig,
} from "./action-runner.mjs";

const sha = "a".repeat(40);
const other = "c".repeat(40);
const base = {
  harness: "eve",
  agentRef: sha,
  agentRepository: "example/agents",
  agentPaths: '["agent"]',
  model: "openai/test",
  dataset: "terminal-bench-2.0",
  task: "fix-git",
  attempts: "1",
  output: "results",
  runnerRevision: sha,
  execution: "vercel-sandbox",
};
const noAgent = {
  harness: "opencode",
  model: "openai/test",
  dataset: "terminal-bench-2.0",
  task: "fix-git",
  attempts: "1",
  output: "results",
  runnerRevision: sha,
  execution: "vercel-sandbox",
};
const githubEnv = {
  EVE_BENCH_BLOB_READ_WRITE_TOKEN: "SECRET_BLOB_TOKEN",
  GITHUB_REPOSITORY: "example/agents",
  GITHUB_RUN_ID: "77",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
};

function result(harness, reward = 1, job = `ci-${harness}`, sourceRevision = sha, extra = {}) {
  return {
    job,
    harness,
    model: "openai/test",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    trials: [
      {
        task: "fix-git",
        attempt: 1,
        harness,
        model: "openai/test",
        reward,
        agent: { status: "completed", exitCode: 0, durationMs: extra.durationMs ?? 20_000 },
        verifier: { status: "completed", exitCode: 0, durationMs: 1 },
        ...(extra.usage ? { usage: extra.usage } : {}),
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      },
    ],
    summary: { tasks: 1, attempts: 1, resolved: reward === 1 ? 1 : 0, meanReward: reward },
    provenance: {
      runner: { repository: "example/bench", revision: sha },
      source: { repository: "example/agents", revision: sourceRevision, path: "agent" },
      run: {
        repository: "example/agents",
        id: "12",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/12",
      },
      execution: {
        attempts: 1,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      modelVersion: FIXTURE_MODEL_VERSION,
      ...harnessProvenance(harness, sourceRevision),
      verifiers: { "fix-git": "sha256:fixture" },
    },
  };
}

test("harness lists are parsed from comma-separated input: order kept, distinct, known", () => {
  assert.deepEqual(parseHarnesses("eve"), ["eve"]);
  assert.deepEqual(parseHarnesses(" pi, eve ,opencode"), ["pi", "eve", "opencode"]);
  assert.throws(
    () => parseHarnesses("eve,nope"),
    /unknown harness: nope \(expected one of eve, oracle/u,
  );
  assert.throws(() => parseHarnesses("pi,pi"), /must be distinct/u);
  assert.throws(() => parseHarnesses(""), /harness is required/u);
  assert.deepEqual(validateConfig({ ...base, harness: "eve,pi" }).harnesses, ["eve", "pi"]);
  assert.equal(validateConfig({ ...base, harness: "eve,pi" }).harness, "eve,pi");
  assert.throws(
    () => validateConfig({ ...base, harness: "eve,pi", template: "snap_1" }),
    /single harness/u,
  );
});

test("reasoning defaults to high, accepts the shared levels, and reaches every harness request", () => {
  assert.equal(validateConfig(base).reasoning, "high");
  const low = validateConfig({ ...base, harness: "eve,opencode,pi", reasoning: "low" });
  assert.equal(low.reasoning, "low");
  for (const harness of low.harnesses)
    assert.equal(
      harnessRequest(low, harness, { lock: {}, tasks: [], taskDirs: [] }, "job").reasoning,
      "low",
    );
  assert.throws(
    () => validateConfig({ ...base, reasoning: "xhigh" }),
    /reasoning must be one of low, medium, high/u,
  );
});

test("compaction inputs combine into one eve option and reach the harness request", () => {
  assert.equal(validateConfig(base).compaction, undefined);
  assert.equal(
    harnessRequest(validateConfig(base), "eve", { tasks: [] }, "job").compaction,
    undefined,
  );
  const config = validateConfig({
    ...base,
    compaction: "text",
    contextWindow: "64000",
    compactionThreshold: "0.8",
  });
  assert.deepEqual(config.compaction, {
    strategy: "text",
    contextWindowTokens: 64_000,
    threshold: 0.8,
  });
  assert.equal("contextWindow" in config, false);
  assert.deepEqual(
    harnessRequest(config, "eve", { tasks: [] }, "job").compaction,
    config.compaction,
  );
  assert.deepEqual(validateConfig({ ...base, compaction: "reference" }).compaction, {
    strategy: "reference",
  });
  for (const [input, message] of [
    [
      { compaction: "bogus" },
      /compaction must be one of default, text, text-bottom, reference, native/u,
    ],
    [{ contextWindow: "1000" }, /require compaction/u],
    [{ compactionThreshold: "0.5" }, /require compaction/u],
    [{ compaction: "text", contextWindow: "12.5" }, /context-window must be a positive integer/u],
    [
      { compaction: "text", compactionThreshold: "1.1" },
      /compaction-threshold must be greater than 0/u,
    ],
    [{ compaction: "text", harness: "pi", agentPaths: "" }, /compaction only applies to eve/u],
  ])
    assert.throws(() => validateConfig({ ...base, ...input }), message, JSON.stringify(input));
});

test("agent-paths is eve-only while repository and ref are optional store metadata for peer harnesses", () => {
  assert.equal(usesAgentSource(["pi", "opencode"]), false);
  assert.equal(usesAgentSource(["pi", "eve"]), true);
  const config = validateConfig(noAgent);
  assert.deepEqual(config.harnesses, ["opencode"]);
  assert.equal(config.agentRepository, undefined);
  assert.throws(
    () => validateConfig({ ...noAgent, harness: "opencode,eve" }),
    /agentRef is required for eve/u,
  );
  assert.throws(
    () => validateConfig({ ...noAgent, agentRepository: "example/agents" }),
    /agent-repository and agent-ref must be provided together/u,
  );
  assert.throws(
    () => validateConfig({ ...noAgent, agentRef: sha }),
    /agent-repository and agent-ref must be provided together/u,
  );
  assert.throws(
    () => validateConfig({ ...noAgent, agentPaths: '["agent"]' }),
    /agentPaths only applies to the eve harness/u,
  );
  const peerWithStore = validateConfig({
    ...noAgent,
    agentRepository: "example/agents",
    agentRef: sha,
  });
  assert.equal(peerWithStore.agentRepository, "example/agents");
  assert.equal(peerWithStore.agentRef, sha);
  assert.equal(peerWithStore.agentPath, undefined);
  assert.equal(sandboxBackendOptions(config, "/tmp/action", {}).agentSource, undefined);
  assert.equal(sandboxBackendOptions(peerWithStore, "/tmp/action", {}).agentSource, undefined);
  assert.equal(
    sandboxBackendOptions(validateConfig(base), "/tmp/action", {}).agentSource.repository,
    "example/agents",
  );
  const request = harnessRequest(config, "opencode", { tasks: ["fix-git"] }, "job");
  assert.equal(request.harness, "opencode");
  assert.equal(request.agent, undefined);
});

test("trial names carry the harness only in multi-harness runs and merged status tags every row", () => {
  assert.equal(trialName({ harness: "opencode", task: "fix-git", attempt: 2 }, false), "fix-git#2");
  assert.equal(
    trialName({ harness: "opencode", task: "fix-git", attempt: 2 }, true),
    "opencode/fix-git#2",
  );
  const jobs = [
    { harness: "eve", job: "c" },
    { harness: "opencode", job: "o" },
  ];
  const merged = mergeStatuses(jobs, [
    {
      state: "running",
      done: 1,
      total: 2,
      failed: 1,
      running: ["fix-git#2"],
      trials: [{ task: "fix-git", attempt: 2, phase: "run benchmark worker" }],
      finished: [
        {
          task: "fix-git",
          attempt: 1,
          reward: null,
          agentStatus: "failed",
          durationMs: 5,
          error: "boom",
        },
      ],
    },
    {
      state: "provisioning",
      done: 0,
      total: 2,
      failed: 0,
      running: [],
      phase: "install docker",
      trials: [],
      finished: [],
    },
  ]);
  assert.equal(merged.state, "running");
  assert.equal(merged.multiHarness, true);
  assert.deepEqual([merged.done, merged.total, merged.failed], [1, 4, 1]);
  assert.deepEqual(merged.running, ["eve/fix-git#2"]);
  const rows = renderProgress(merged, Date.parse("2026-01-01T00:01:00Z"));
  assert.match(rows.join("\n"), /✗ eve\/fix-git#1  incomplete/u);
  const failed = mergeStatuses(jobs, [
    { state: "running", done: 0, total: 2, running: [] },
    { state: "failed", done: 0, total: 2, running: [], error: "template exploded" },
  ]);
  assert.deepEqual(failed.failures, [
    { harness: "opencode", message: "opencode: template exploded" },
  ]);
  assert.equal(
    failed.state,
    "running",
    "a failed job does not end the run while another is running",
  );
  assert.equal(failed.settled, false);
  const provisioning = mergeStatuses(jobs, [
    { state: "provisioning", phase: "prepare agent", done: 0, total: 2 },
    { state: "failed", done: 0, total: 2, error: "template exploded" },
  ]);
  assert.deepEqual(
    [provisioning.state, provisioning.phase, provisioning.settled],
    ["provisioning", "prepare agent", false],
  );
  const partial = mergeStatuses(jobs, [
    { state: "completed", done: 2, total: 2 },
    { state: "failed", done: 0, total: 2, error: "template exploded" },
  ]);
  assert.deepEqual([partial.state, partial.settled, partial.failures.length], ["failed", true, 1]);
  const lost = mergeStatuses(jobs, [{ state: "timed_out", done: 0, total: 2 }, undefined]);
  assert.deepEqual(
    lost.failures.map((failure) => failure.message),
    ["eve: Benchmark job timed_out", "opencode: Benchmark job disappeared: o"],
  );
  assert.equal(lost.settled, true);
  const done = mergeStatuses(jobs, [
    { state: "completed", done: 2, total: 2 },
    { state: "completed", done: 2, total: 2 },
  ]);
  assert.deepEqual([done.state, done.settled, done.failures], ["completed", true, []]);
  assert.equal(
    mergeStatuses([jobs[0]], [{ state: "running", done: 0, total: 1, running: ["fix-git#1"] }])
      .multiHarness,
    false,
  );
});

test("header lists live harnesses in order, eve-family with its ref, then store entries", () => {
  const config = {
    job: "ci-1",
    harnesses: ["eve", "pi", "opencode"],
    agentRef: sha,
    model: "openai/test",
    dataset: "swe-lean",
    attempts: 1,
    execution: "vercel-sandbox",
    team: "team",
    vcpus: 4,
    concurrency: 4,
    baselines: ["eve"],
    references: ["codex"],
  };
  const lines = renderHeader({ total: 24 }, config).split("\n");
  assert.equal(
    lines[1],
    `agents: eve@${sha.slice(0, 7)}, pi, opencode, eve@baseline (store), codex (store) · openai/test`,
  );
  assert.equal(
    lines[3],
    "trials: 1 trial per task · 8 tasks · 40 trial runs (24 new, 16 from the store)",
  );
  assert.equal(lines[4], "runtime: vercel-sandbox/team · 4 vcpus · pool 4 per harness");
  const solo = renderHeader(
    { total: 8 },
    { ...config, harnesses: ["opencode"], agentRef: undefined, baselines: [], references: [] },
  ).split("\n");
  assert.equal(solo[1], "agents: opencode · openai/test");
  assert.equal(solo[4], "runtime: vercel-sandbox/team · 4 vcpus · pool 4");
});

function fakeBackend(results, { fail, error = "worker exploded", runningPolls = 0, onPoll } = {}) {
  const started = [],
    cancelled = [],
    polls = new Map();
  return {
    started,
    cancelled,
    async start(request) {
      started.push(request);
    },
    async status(job) {
      const harness = started.find((request) => request.job === job)?.harness;
      if (!harness) return undefined;
      const poll = (polls.get(job) ?? 0) + 1;
      polls.set(job, poll);
      onPoll?.(harness, poll);
      if (cancelled.includes(job))
        return { job, state: "cancelled", done: 0, total: 1, running: [] };
      if (fail === harness) return { job, state: "failed", done: 0, total: 1, running: [], error };
      // Healthy jobs are still running when the failing one ends, so a cancel here would cut them short.
      if (poll <= runningPolls)
        return { job, state: "running", done: 0, total: 1, running: ["fix-git#1"] };
      return { job, state: "completed", done: 1, total: 1, running: [], finished: [] };
    },
    async result(job) {
      const harness = started.find((request) => request.job === job)?.harness;
      return results[harness] && !cancelled.includes(job)
        ? structuredClone({ ...results[harness], job })
        : undefined;
    },
    async cancel(job) {
      cancelled.push(job);
      return true;
    },
  };
}

class FakeBlobClient {
  objects = new Map();
  writes = [];
  async *list(prefix) {
    for (const [pathname, body] of [...this.objects].sort())
      if (pathname.startsWith(prefix))
        yield { pathname, url: `https://store.test/${pathname}`, size: Buffer.byteLength(body) };
  }
  async get(url) {
    const body = this.objects.get(url.replace("https://store.test/", ""));
    return body === undefined ? undefined : Buffer.from(body);
  }
  async put(pathname, body) {
    this.objects.set(pathname, body);
    this.writes.push(pathname);
    return { url: `https://store.test/${pathname}` };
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
    client.objects.set(`${entryDirectory(meta)}result.json`, JSON.stringify(saved));
    client.objects.set(`${entryDirectory(meta)}entry.json`, JSON.stringify(meta));
  }
  return { client, store };
}
function entry(harness, overrides = {}) {
  return {
    schemaVersion: "1",
    repository: "example/agents",
    harness,
    model: "openai/test",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    source: { revision: other, path: "agent" },
    run: {
      id: "12",
      attempt: 1,
      url: "https://github.com/example/agents/actions/runs/12",
      event: "push",
      ref: "refs/heads/main",
    },
    runnerRevision: sha,
    task: null,
    attempts: 1,
    publishedAt: "2026-02-01T00:00:00.000Z",
    resultUrl: "pending",
    ...overrides,
  };
}

async function quiet(fn) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try {
    return { value: await fn(), stderr: lines };
  } finally {
    console.error = original;
  }
}

test("a single non-eve harness runs without any agent source and reports as measured", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-solo-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const backend = fakeBackend({ opencode: result("opencode") });
  const { value: report } = await quiet(() =>
    run(validateConfig(noAgent), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      env: {},
      progress: { tty: false, write() {} },
    }),
  );
  assert.equal(backend.started.length, 1);
  assert.equal(backend.started[0].harness, "opencode");
  assert.match(backend.started[0].job, /^ci-local-[a-z0-9]+-1-opencode$/u);
  assert.equal(report.status, "measured");
  assert.deepEqual(report.harnesses, ["opencode"]);
  assert.equal(report.manifest.source, null);
  assert.equal(report.comparison, undefined);
  assert.equal(
    JSON.parse(await readFile(join(workspace, "results/jobs/opencode/result.json"), "utf8"))
      .harness,
    "opencode",
  );
  const markdown = await readFile(join(workspace, "results/report.md"), "utf8");
  assert.match(markdown, /^Harness: opencode$/mu);
  assert.doesNotMatch(markdown, /candidate/iu);
  assert.match(
    markdown,
    /## Correctness\n\n\| Harness \| Position \| Score \| Δ \| 95% CI \|\n\| --- \| ---: \| ---: \| ---: \| ---: \|\n\| `opencode` \(Winner\) \| 1st \| 1\/1 \(100%\) \| ±0 \| — \|\n\n<details><summary>All harnesses and tasks<\/summary>/u,
  );
  assert.match(
    markdown,
    /## Latency\n\n\| Harness \| Position \| Score \| Δ \| 95% CI \|\n\| --- \| ---: \| ---: \| ---: \| ---: \|\n\| `opencode` \(Winner\) \| 1st \| 20s \| ±0 \| — \|/u,
  );
  assert.match(markdown, /## Token usage\n\nNo data\./u);
});

test("several harnesses run as peers, compare live, and resolve a same-harness baseline each from the store", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-multi-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const usage = (input, output) => ({
    inputTokens: input,
    outputTokens: output,
    cachedTokens: 0,
    costUsd: 0,
  });
  const backend = fakeBackend({
    eve: result("eve", 1, "x", sha, { durationMs: 60_000, usage: usage(200_000, 8_000) }),
    pi: result("pi", 1, "x", sha, { durationMs: 30_000, usage: usage(100_000, 5_000) }),
    opencode: result("opencode", 0, "x", sha, { durationMs: 20_000, usage: usage(150_000, 6_000) }),
  });
  const { store, client } = fakeStore([
    [
      entry("eve"),
      result("eve", 0, "base", other, { durationMs: 90_000, usage: usage(300_000, 9_000) }),
    ],
    [
      entry("pi", { publishedAt: "2026-02-02T00:00:00.000Z" }),
      result("pi", 1, "base", other, { durationMs: 40_000, usage: usage(110_000, 5_000) }),
    ],
    [
      entry("codex"),
      result("codex", 1, "ref", other, { durationMs: 45_000, usage: usage(120_000, 4_000) }),
    ],
  ]);
  const { value: report, stderr } = await quiet(() =>
    run(validateConfig({ ...base, harness: "eve,pi,opencode", publish: "true" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: githubEnv,
      progress: { tty: false, write() {} },
    }),
  );
  assert.deepEqual(
    backend.started.map((request) => request.harness),
    ["eve", "pi", "opencode"],
  );
  assert.deepEqual(report.harnesses, ["eve", "pi", "opencode"]);
  assert.equal(report.status, "comparable");
  assert.deepEqual(Object.keys(report.manifest.results), ["eve", "pi", "opencode"]);
  assert.deepEqual(Object.keys(report.manifest.baselines), ["eve", "pi"]);
  assert.deepEqual(
    report.manifest.references.map((reference) => reference.harness),
    ["codex"],
  );
  assert.equal(report.assessments["eve"].status, "comparable");
  assert.deepEqual(report.assessments["eve"].deltas, [
    { task: "fix-git", base: 0, candidate: 1, delta: 1 },
  ]);
  assert.equal(report.assessments.pi.status, "comparable");
  assert.equal(report.assessments.opencode.status, "measured");
  assert.equal(report.comparison.comparison.compatible, true);
  assert.deepEqual(
    report.comparison.references.map((reference) => reference.status),
    ["loaded"],
  );
  for (const harness of ["eve", "pi", "opencode"])
    assert.equal(
      JSON.parse(await readFile(join(workspace, `results/jobs/${harness}/result.json`), "utf8"))
        .harness,
      harness,
    );
  await readFile(join(workspace, "results/jobs/baselines/eve/result.json"));
  await readFile(join(workspace, "results/jobs/references/codex/result.json"));
  // publish=true stores every complete live result, keyed by its own harness.
  assert.deepEqual(
    client.writes
      .filter((path) => path.endsWith("entry.json"))
      .map((path) => path.split("/")[5])
      .sort(),
    ["eve", "opencode", "pi"],
  );
  assert.deepEqual(Object.keys(report.store.published).sort(), ["eve", "opencode", "pi"]);
  const markdown = await readFile(join(workspace, "results/report.md"), "utf8");
  assert.match(markdown, /^Harnesses: eve, pi, opencode$/mu);
  assert.match(
    markdown,
    /<details><summary><b>eve<\/b> · comparable<\/summary>\n\nBaseline: c{40}/u,
  );
  assert.match(markdown, /<details><summary><b>opencode<\/b> · measured<\/summary>/u);
  // Only this run's harnesses rank (ties for first go to current); each stored baseline is compared with its own harness alone.
  assert.match(
    markdown,
    new RegExp(
      "## Correctness\\n\\n\\| Harness \\| Position \\| Score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\(Current\\) \\| 1st \\| 1/1 \\(100%\\) \\| ±0 \\| — \\|\\n\\| `pi` \\| 1st \\| 1/1 \\(100%\\) \\| ±0 \\| — \\|\\n\\| `opencode` \\| 2nd \\| 0/1 \\(0%\\) \\| -100% \\| — \\|\\n\\n_`codex \\(store\\)` is from an earlier run and not ranked_\\n\\n\\| Harness \\| Score \\| Own baseline \\| Baseline score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\| 1/1 \\(100%\\) \\| `eve@c{7}` \\| 0/1 \\(0%\\) \\| \\+100% \\| — \\|\\n\\| `pi` \\| 1/1 \\(100%\\) \\| `pi@c{7}` \\| 1/1 \\(100%\\) \\| ±0 \\| — \\|\\n\\n_Own baseline: the same harness's stored result from earlier run\\(s\\), paired by task and never ranked_",
      "u",
    ),
  );
  assert.match(
    markdown,
    new RegExp(
      "## Latency\\n\\n\\| Harness \\| Position \\| Score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `opencode` \\(Winner\\) \\| 1st \\| 20s \\| ±0 \\| — \\|\\n\\| `pi` \\| 2nd \\| 30s \\| \\+10s \\| — \\|\\n\\| `eve@a{7}` \\(Current\\) \\| 3rd \\| 1m00s \\| \\+40s \\| — \\|\\n\\n_`codex \\(store\\)` is from an earlier run and not ranked_\\n\\n\\| Harness \\| Score \\| Own baseline \\| Baseline score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\| 1m00s \\| `eve@c{7}` \\| 1m30s \\| -30s \\| — \\|\\n\\| `pi` \\| 30s \\| `pi@c{7}` \\| 40s \\| -10s \\| — \\|",
      "u",
    ),
  );
  assert.match(
    markdown,
    new RegExp(
      "## Token usage\\n\\n\\| Harness \\| Position \\| Score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `pi` \\(Winner\\) \\| 1st \\| 100K↑ 5K↓ \\| ±0 \\| — \\|\\n\\| `opencode` \\| 2nd \\| 150K↑ 6K↓ \\| \\+50K↑ \\+1K↓ \\| — \\|\\n\\| `eve@a{7}` \\(Current\\) \\| 3rd \\| 200K↑ 8K↓ \\| \\+100K↑ \\+3K↓ \\| — \\|\\n\\n_`codex \\(store\\)` is from an earlier run and not ranked_\\n\\n\\| Harness \\| Score \\| Own baseline \\| Baseline score \\| Δ \\| 95% CI \\|\\n\\| --- \\| ---: \\| ---: \\| ---: \\| ---: \\| ---: \\|\\n\\| `eve@a{7}` \\| 200K↑ 8K↓ \\| `eve@c{7}` \\| 300K↑ 9K↓ \\| -100K↑ -1K↓ \\| — \\|\\n\\| `pi` \\| 100K↑ 5K↓ \\| `pi@c{7}` \\| 110K↑ 5K↓ \\| -10K↑ ±0↓ \\| — \\|",
      "u",
    ),
  );
  assert.match(
    markdown,
    new RegExp(
      `\\| Task \\| eve@${sha.slice(0, 7)} \\| pi \\| opencode \\| codex \\(store\\) \\| eve@c{7} \\| pi@c{7} \\|`,
      "u",
    ),
  );
  assert.match(
    markdown,
    /\| fix-git \| \*\*1\/1\*\* \| \*\*1\/1\*\* \| 0\/1 \| \*\*1\/1\*\* \| 0\/1 \| \*\*1\/1\*\* \|/u,
    "ties are all bold",
  );
  assert.match(markdown, /\| fix-git \| 1m00s \| 30s \| \*\*20s\*\* \| 45s \| 1m30s \| 40s \|/u);
  assert.match(
    markdown,
    /\| fix-git \| 200K↑ 8K↓ \| \*\*100K↑ 5K↓\*\* \| 150K↑ 6K↓ \| 120K↑ 4K↓ \| 300K↑ 9K↓ \| 110K↑ 5K↓ \|/u,
  );
  assert.match(
    markdown,
    /\| eve \/ fix-git \/ 1 \|/u,
    "per-trial performance rows carry the harness",
  );
  assert.doesNotMatch(
    markdown,
    /Candidate:|candidate-only|## Task: fix-git|Score \(mean reward\)/u,
  );
  assert.ok(stderr.every((line) => !line.includes("SECRET_BLOB_TOKEN")));
});

test("a harness that fails to prepare leaves only itself unmeasured: the other jobs run on and are reported", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-fail-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const error =
    "prepare benchmark harness bundle: node exited 1: Failed to pre-install @opencode-ai/plugin@1.18.30";
  const backend = fakeBackend(
    { eve: result("eve"), pi: result("pi", 0) },
    { fail: "opencode", error, runningPolls: 3 },
  );
  const { value: report, stderr } = await quiet(() =>
    run(validateConfig({ ...base, harness: "eve,opencode,pi" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      pollMs: 1,
      env: {},
      progress: { tty: false, write() {} },
    }),
  );
  assert.deepEqual(backend.cancelled, [], "no job is cancelled when one harness fails");
  assert.equal(report.status, "incomplete");
  assert.match(exitReason(report), /^eve-bench: exiting 1 because the run is incomplete$/mu);
  assert.deepEqual(report.harnesses, ["eve", "opencode", "pi"]);
  assert.equal(report.assessments["eve"].status, "measured");
  assert.equal(report.assessments.pi.status, "measured");
  assert.equal(report.assessments.opencode.status, "incomplete");
  assert.equal(report.results["eve"].summary.resolved, 1);
  assert.equal(report.results.pi.trials[0].reward, 0);
  assert.deepEqual(report.results.opencode.trials, []);
  assert.ok(report.issues.includes(`opencode: ${error}`));
  assert.ok(report.issues.includes("opencode: missing measurement fix-git#1"));
  assert.ok(
    !report.issues.some((issue) => /^(eve|pi): missing measurement/u.test(issue)),
    report.issues.join("\n"),
  );
  assert.equal(
    report.manifest.dataset.commit,
    "fixture",
    "the manifest names the measured dataset, not the placeholder",
  );
  assert.match(
    stderr.join("\n"),
    /opencode: prepare benchmark harness bundle.*\(the other harnesses keep running\)/u,
  );
  const saved = JSON.parse(await readFile(join(workspace, "results/report.json"), "utf8"));
  assert.equal(saved.assessments.pi.status, "measured");
  const comment = await readFile(join(workspace, "results/comment.md"), "utf8");
  assert.match(comment, /eve/u);
  assert.match(comment, /\bpi\b/u);
  assert.match(
    comment,
    /> ⚠️ Incomplete: opencode: prepare benchmark harness bundle: .*Failed to pre-install/u,
  );
});

test("an interrupt still cancels every harness job and leaves the run incomplete", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-interrupt-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  let sent = false;
  const backend = fakeBackend(
    { eve: result("eve"), pi: result("pi") },
    {
      runningPolls: Infinity,
      onPoll() {
        if (!sent) {
          sent = true;
          process.emit("SIGINT", "SIGINT");
        }
      },
    },
  );
  const { value: report } = await quiet(() =>
    run(validateConfig({ ...base, harness: "eve,pi" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      pollMs: 1,
      env: {},
      progress: { tty: false, write() {} },
    }),
  );
  assert.deepEqual(
    new Set(backend.cancelled),
    new Set(backend.started.map((request) => request.job)),
  );
  assert.equal(report.status, "incomplete");
  assert.match(report.issues.join("\n"), /interrupted by SIGINT/u);
  assert.deepEqual(report.results.pi.trials, []);
  assert.equal(process.listenerCount("SIGINT"), 0, "run() removes its interrupt handler");
});

test("a global failure after the jobs start cancels every job", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-global-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const backend = fakeBackend({}, { runningPolls: Infinity });
  backend.status = async () => {
    throw new Error("sandbox API unreachable");
  };
  const { value: report } = await quiet(() =>
    run(validateConfig({ ...base, harness: "eve,pi" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      pollMs: 1,
      env: {},
      progress: { tty: false, write() {} },
    }),
  );
  assert.deepEqual(
    new Set(backend.cancelled),
    new Set(backend.started.map((request) => request.job)),
  );
  assert.equal(report.status, "incomplete");
  assert.ok(report.issues.includes("sandbox API unreachable"));
});

test("an incomplete harness marks the whole run incomplete and is not published", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-harness-incomplete-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const broken = result("pi");
  broken.trials[0].reward = null;
  const backend = fakeBackend({ eve: result("eve"), pi: broken });
  const { store, client } = fakeStore();
  const { value: report } = await quiet(() =>
    run(validateConfig({ ...base, harness: "eve,pi", publish: "true" }), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      store,
      env: githubEnv,
      progress: { tty: false, write() {} },
    }),
  );
  assert.equal(report.status, "incomplete");
  assert.equal(report.assessments["eve"].status, "measured");
  assert.equal(report.assessments.pi.status, "incomplete");
  assert.deepEqual(Object.keys(report.store.published), ["eve"]);
  assert.equal(client.writes.filter((path) => path.includes("/pi/")).length, 0);
  assert.match(
    report.issues.join("\n"),
    /The pi result was not published because its measurement is incomplete/u,
  );
});

test("performance details prefix rows with the harness only across several harnesses", () => {
  assert.doesNotMatch(renderPerformanceDetails(result("eve")), /eve \/ fix-git/u);
  assert.match(
    renderPerformanceDetails([result("eve"), result("opencode", 0)]),
    /\| opencode \/ fix-git \/ 1 \|/u,
  );
});

test("trials.logs discovers harnesses from result.json, needs --harness only for several, and lists all", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "eve-harness-logs-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  await mkdir(join(output, "jobs/renamed-dir"), { recursive: true });
  await writeFile(join(output, "jobs/renamed-dir/result.json"), JSON.stringify(result("eve")));
  await mkdir(join(output, "trials/eve/fix-git/1"), { recursive: true });
  await writeFile(join(output, "trials/eve/fix-git/1/agent.log"), "eve line\n");
  const solo = await app.trials.logs({ run: output, task: "fix-git" });
  assert.equal(solo.trial.harness, "eve");
  assert.deepEqual(solo.agentTail, ["eve line"]);
  await mkdir(join(output, "jobs/opencode"), { recursive: true });
  await writeFile(join(output, "jobs/opencode/result.json"), JSON.stringify(result("opencode", 0)));
  const listing = await app.trials.logs({ run: output });
  assert.deepEqual(listing.trials.map((trial) => [trial.harness, trial.status]).sort(), [
    ["eve", "resolved"],
    ["opencode", "unresolved"],
  ]);
  await assert.rejects(app.trials.logs({ run: output, task: "fix-git" }), (error) =>
    /several harnesses \((eve, opencode|opencode, eve)\); pass --harness/u.test(
      error.data?.reason ?? "",
    ),
  );
  const picked = await app.trials.logs({ run: output, task: "fix-git", harness: "opencode" });
  assert.equal(picked.trial.harness, "opencode");
  assert.equal(picked.status, "unresolved");
});

test("bin: run arguments accept repeated and comma-separated harnesses, and routing sends run/-a/--harness to the wrapper", () => {
  const parsed = parseRunArgs([
    "-a",
    "eve",
    "-a",
    "pi,opencode",
    "--model",
    "m",
    "--execution",
    "vercel-sandbox",
    "--",
    "--dataset",
    "data",
  ]);
  assert.deepEqual(parsed.options.harnesses, ["eve", "pi", "opencode"]);
  assert.equal(parsed.options.usesAgent, true);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.rest, ["--dataset", "data"]);
  assert.deepEqual(
    parseRunArgs(["--harness", "opencode,opencode", "--model", "m"]).options.harnesses,
    ["opencode"],
  );
  assert.equal(parseRunArgs(["--harness", "opencode", "--model", "m"]).options.usesAgent, false);
  assert.match(
    parseRunArgs(["--model", "m"]).problems.join("\n"),
    /-a\/--harness is required, for example: eve-bench run -a eve/u,
  );
  assert.match(
    parseRunArgs(["-a", "nope", "--model", "m"]).problems.join("\n"),
    /unknown harness nope; valid: eve, oracle/u,
  );
  assert.match(
    parseRunArgs(["-a", "eve,pi", "--model", "m"]).problems.join("\n"),
    /--execution local runs exactly one harness; pass --execution vercel-sandbox/u,
  );
  assert.match(
    parseRunArgs(["-a", "pi", "--model", "m", "--agent-dir", "/x"]).problems.join("\n"),
    /--agent-dir only applies to eve;/u,
  );
  assert.throws(() => validateConfig({ ...base, compare: "codex" }), /unknown option --compare/u);
  assert.deepEqual(route(["run", "-a", "pi"]), { script: "./run.mjs", args: ["-a", "pi"] });
  assert.deepEqual(route(["-a", "pi", "--model", "m"]), {
    script: "./run.mjs",
    args: ["-a", "pi", "--model", "m"],
  });
  assert.deepEqual(route(["--harness", "pi"]), { script: "./run.mjs", args: ["--harness", "pi"] });
  assert.deepEqual(route(["jobs", "list"]), {
    script: "../src/surfaces/cli.ts",
    args: ["jobs", "list"],
  });
  assert.deepEqual(route(["eve", "--model", "m"]), {
    script: "../src/surfaces/cli.ts",
    args: ["eve", "--model", "m"],
  });
});

test("bin/eve-bench.mjs runs through an npm-link style symlink", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-bench-bin-"));
  try {
    const link = join(dir, "eve-bench");
    await symlink(resolve(fileURLToPath(import.meta.url), "../../bin/eve-bench.mjs"), link);
    const { stdout } = await promisify(execFile)(process.execPath, [link, "--help"], {
      timeout: 60_000,
    });
    assert.match(stdout, /eve-bench/u);
    const unknown = await promisify(execFile)(process.execPath, [link, "eve"], {
      timeout: 60_000,
    }).catch((error) => error);
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.stderr, /eve/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("contenders are validated as <harness>[@head|@baseline|@store], deduped, order kept, and recorded in the manifest", () => {
  assert.deepEqual(parseContenders(""), []);
  assert.deepEqual(parseContenders(" eve@baseline, eve@head ,opencode, pi@store, eve@head"), [
    "eve@baseline",
    "eve@head",
    "opencode",
    "pi@store",
  ]);
  for (const bad of ["eve@main", "nope@head", "eve@head@x", "@head"]) {
    assert.throws(
      () => parseContenders(bad),
      new RegExp(
        `invalid contender ${bad}: expected <harness>, <harness>@head, <harness>@baseline, or <harness>@store with a known harness`,
        "u",
      ),
    );
  }
  const config = validateConfig({
    ...base,
    harness: "eve,opencode",
    contenders: "eve@baseline,eve@head",
  });
  assert.deepEqual(config.contenders, ["eve@baseline", "eve@head"]);
  assert.deepEqual(validateConfig(base).contenders, []);
  assert.deepEqual(buildManifest(config, [result("eve"), result("opencode")]).contenders, [
    "eve@baseline",
    "eve@head",
  ]);
});

test("bin: run accepts --keep-template [true|false] and --reasoning, and rejects leftovers the target does not accept", () => {
  const sandbox = ["-a", "pi", "--model", "m", "--execution", "vercel-sandbox"];
  for (const [argv, expected] of [
    [["--keep-template"], true],
    [["--keep-template", "true"], true],
    [["--keep-template", "false"], false],
    [["--keep-template", "--task", "t"], true],
  ]) {
    const parsed = parseRunArgs([...sandbox, ...argv]);
    assert.deepEqual(parsed.problems, [], argv.join(" "));
    assert.equal(parsed.options.keepTemplate, expected, argv.join(" "));
    assert.deepEqual(parsed.rest, []);
  }
  assert.match(
    parseRunArgs([...sandbox, "--keep-template", "yes"]).problems.join("\n"),
    /--keep-template takes true or false, got yes/u,
  );
  assert.equal(parseRunArgs([...sandbox, "--reasoning", "low"]).options.reasoning, "low");
  assert.equal(parseRunArgs(sandbox).options.reasoning, "high");
  assert.match(
    parseRunArgs([...sandbox, "--reasoning", "max"]).problems.join("\n"),
    /--reasoning must be one of low, medium, high/u,
  );
  assert.deepEqual(
    parseRunArgs([...sandbox, "--", "--cohort", "smoke", "--attempts", "3"]).problems,
    [],
  );
  assert.match(
    parseRunArgs([...sandbox, "--", "--wait"]).problems.join("\n"),
    /--wait is not accepted by release\/action-runner\.mjs/u,
  );
  assert.match(
    parseRunArgs([...sandbox, "--cohort"]).problems.join("\n"),
    /--cohort requires a value/u,
  );
  const local = ["-a", "pi", "--model", "m"];
  assert.deepEqual(
    parseRunArgs([...local, "--", "--native-build", "--cohort", "smoke", "--job", "j"]).problems,
    [],
  );
  assert.deepEqual(parseRunArgs([...local, "--bogus", "1"]).problems, [
    `--bogus is not accepted by \`jobs start\` (--execution local); accepted extra flags: ${[...LOCAL_PASSTHROUGH.keys()].join(" ")}`,
  ]);
  assert.match(
    parseRunArgs([...local, "--publish", "false"]).problems.join("\n"),
    /--publish is not accepted by `jobs start`/u,
  );
  assert.match(parseRunArgs([...local, "stray"]).problems.join("\n"), /unexpected argument stray/u);
});

test("bin: every local passthrough flag is a jobs start option", async () => {
  const { cli } = await import("../src/surfaces/cli.ts");
  let help = "";
  assert.equal(
    await cli.run(["jobs", "start", "--help"], { io: { stdout: (text) => (help += text) } }),
    0,
  );
  const surface = new Set(["--wait", "--format", "--json"]);
  for (const flag of LOCAL_PASSTHROUGH.keys())
    if (!surface.has(flag)) assert.match(help, new RegExp(`\\n\\s+${flag}\\b`, "u"), flag);
});

test("validateConfig rejects the input combinations the action now forwards unconditionally", () => {
  assert.throws(
    () => validateConfig({ ...noAgent, agentPaths: '["packages/eve"]' }),
    /agentPaths only applies to the eve harness/u,
  );
  assert.throws(
    () => validateConfig({ ...base, harness: "eve, pi", agentRef: "main" }),
    /agent-ref must be an immutable 40-character commit SHA/u,
  );
});
