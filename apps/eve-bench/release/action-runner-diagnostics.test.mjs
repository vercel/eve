import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harnessProvenance, RUNNER_INPUT } from "./test-fixtures.mjs";
import { promisify } from "node:util";

import { createApp, defineApp } from "capable-kit";

import { app, createTrialsLogsCapability, RunnerErrors } from "../src/app.ts";
import { RunDownloadError } from "../src/core/run-reference.ts";
import {
  assessHarness,
  buildManifest,
  buildReport,
  collectDiagnostics,
  diagnosticEntries,
  investigableTrials,
  investigateHint,
  reportMarkdown,
  trialArchiveSink,
  validateConfig,
} from "./action-runner.mjs";

const exec = promisify(execFile);
const sha = "a".repeat(40);
const config = validateConfig(RUNNER_INPUT);

function trial(task, attempt, overrides = {}) {
  return {
    task,
    attempt,
    harness: "eve",
    model: "openai/test",
    reward: 1,
    agent: { status: "completed", exitCode: 0, durationMs: 5 },
    verifier: { status: "completed", exitCode: 0, durationMs: 1 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}
function candidate(trials) {
  return {
    job: "candidate",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    harness: "eve",
    model: "openai/test",
    trials,
    summary: {
      tasks: trials.length,
      attempts: trials.length,
      resolved: trials.filter((t) => t.reward === 1).length,
      meanReward: 0,
    },
    provenance: {
      runner: { repository: "example/bench", revision: sha },
      source: { repository: "example/agents", revision: sha, path: "agent" },
      run: {
        repository: "example/agents",
        id: "1",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/1",
      },
      execution: {
        attempts: 1,
        concurrency: 1,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      ...harnessProvenance("eve"),
      verifiers: Object.fromEntries(trials.map((t) => [t.task, "sha256:fixture"])),
    },
  };
}

async function archiveOf(t, layout) {
  const dir = await mkdtemp(join(tmpdir(), "eve-diag-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(layout)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const output = join(dir, "archive.tgz");
  await exec(
    "tar",
    ["-czf", output, "-C", dir, ...new Set(Object.keys(layout).map((path) => path.split("/")[0]))],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  return readFile(output);
}

test("investigable trials are incomplete, zero-reward, or agent-failed ones", () => {
  const trials = [
    trial("ok", 1),
    trial("zero", 1, { reward: 0 }),
    trial("nan", 1, { reward: null, error: "boom" }),
    trial("failed", 1, { agent: { status: "failed", exitCode: 1, durationMs: 1 } }),
    trial("timeout", 1, { agent: { status: "timeout", exitCode: null, durationMs: 1 } }),
  ];
  assert.deepEqual(
    investigableTrials(candidate(trials)).map((t) => t.task),
    ["zero", "nan", "failed"],
  );
});

test("the sink extracts sandbox trial archives under trials/<harness>/<task>/<attempt> and rejects unsafe members", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "eve-diag-output-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const sink = trialArchiveSink(join(output, "trials"));
  const archive = await archiveOf(t, {
    "fix-git/1/agent.log": "hello\nworld\n",
    "fix-git/1/agent/events.ndjson": `${JSON.stringify({ type: "turn.failed", error: { message: "model refused" } })}\n`,
    "fix-git/1/verifier.log": "FAIL test_one\n",
  });
  assert.deepEqual(await sink({ harness: "eve", task: "fix-git", attempt: 2 }, archive), {
    archived: true,
  });
  assert.deepEqual(await sink({ harness: "opencode", task: "fix-git", attempt: 2 }, archive), {
    archived: true,
  });
  assert.equal(
    await readFile(join(output, "trials/eve/fix-git/2/agent.log"), "utf8"),
    "hello\nworld\n",
  );
  assert.equal(
    await readFile(join(output, "trials/eve/fix-git/2/verifier.log"), "utf8"),
    "FAIL test_one\n",
  );
  await access(join(output, "trials/eve/fix-git/2/agent/events.ndjson"));
  await access(join(output, "trials/opencode/fix-git/2/agent.log"));
  // Rejections are recorded on the trial, never thrown at the run.
  const rejected = async (trial, bytes) => (await sink(trial, bytes)).note;
  assert.equal(
    await rejected({ harness: "../x", task: "fix-git", attempt: 1 }, archive),
    "trial archive rejected: unsafe trial identity",
  );
  assert.equal(
    await rejected({ task: "fix-git", attempt: 1 }, archive),
    "trial archive rejected: unsafe trial identity",
  );
  const foreign = await archiveOf(t, { "other-task/1/agent.log": "x" });
  assert.match(
    await rejected({ harness: "eve", task: "fix-git", attempt: 1 }, foreign),
    /^trial archive rejected: unsafe archive member: other-task/u,
  );
  assert.equal(
    await rejected({ harness: "eve", task: "../fix-git", attempt: 1 }, archive),
    "trial archive rejected: unsafe trial identity",
  );
  assert.equal(
    await rejected({ harness: "eve", task: "fix-git", attempt: 1 }, Buffer.from("not a tarball")),
    "trial archive rejected: archive is not valid gzip",
  );
  await assert.rejects(access(join(output, "trials/eve/fix-git/1")), { code: "ENOENT" });
  await assert.rejects(access(join(output, "escape.txt")), { code: "ENOENT" });
});

test("reports list diagnostics for failed trials with their captured files, errors, and archive notes", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "eve-diag-report-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  await mkdir(join(output, "trials/eve/fix-git/1/agent"), { recursive: true });
  await writeFile(join(output, "trials/eve/fix-git/1/agent.log"), "log\n");
  await writeFile(join(output, "trials/eve/fix-git/1/agent/events.ndjson"), "{}\n");
  const result = candidate([
    trial("fix-git", 1, { reward: 0, diagnostics: { archived: true } }),
    trial("regex-log", 1, {
      reward: null,
      error: "run benchmark worker: exited 23",
      agent: { status: "failed", exitCode: 23, durationMs: 3 },
      diagnostics: { archived: false, note: "trial archive skipped: too large" },
    }),
    trial("ok-task", 1),
  ]);
  const diagnostics = await collectDiagnostics(config, [result], output);
  assert.deepEqual(diagnostics, [
    {
      harness: "eve",
      task: "fix-git",
      attempt: 1,
      status: "reward 0",
      directory: "trials/eve/fix-git/1",
      files: ["agent.log", "agent/events.ndjson"],
      error: null,
      note: null,
    },
    {
      harness: "eve",
      task: "regex-log",
      attempt: 1,
      status: "incomplete",
      directory: "trials/eve/regex-log/1",
      files: [],
      error: "run benchmark worker: exited 23",
      note: "trial archive skipped: too large",
    },
  ]);
  const report = {
    ...buildReport(
      buildManifest(config, [result]),
      assessHarness(buildManifest(config, [result]), result),
    ),
    diagnostics,
  };
  const markdown = await reportMarkdown(report);
  assert.match(
    markdown,
    /## Diagnostics\n\n1\. fix-git#1 \(reward 0\)\n\n   ```sh\n   eve-bench trials logs <output-dir> --harness eve --task fix-git\n   ```\n\n2\. regex-log#1 \(incomplete\)\n\n   Error: run benchmark worker: exited 23\n\n   trial archive skipped: too large\n\n   No logs captured\.\n\n   ```sh\n   eve-bench trials logs <output-dir> --harness eve --task regex-log\n   ```\n/u,
  );
  assert.doesNotMatch(markdown, /ok-task#1/u);

  const local = await collectDiagnostics({ ...config, execution: "local" }, [result], output);
  assert.equal(local[0].directory, "jobs/eve/fix-git/1");
  // Every live harness joins the list; names carry the harness once more than one runs.
  const opencode = { ...candidate([trial("fix-git", 1, { reward: 0 })]), harness: "opencode" };
  const multi = await collectDiagnostics(config, [result, opencode], output);
  assert.deepEqual(
    multi.map((entry) => [entry.harness, entry.directory]),
    [
      ["eve", "trials/eve/fix-git/1"],
      ["eve", "trials/eve/regex-log/1"],
      ["opencode", "trials/opencode/fix-git/1"],
    ],
  );
  const localMulti = await collectDiagnostics(
    { ...config, execution: "local" },
    [result, opencode],
    output,
  );
  assert.equal(localMulti[2].directory, "jobs/opencode/fix-git/1");
  const multiMarkdown = await reportMarkdown({
    ...report,
    harnesses: ["eve", "opencode"],
    results: { eve: result, opencode },
    diagnostics: multi,
  });
  assert.match(multiMarkdown, /\d\. eve\/fix-git#1 \(reward 0\)/u);
  assert.match(
    multiMarkdown,
    /\d\. opencode\/fix-git#1 \(reward 0\)\n\n   No logs captured\.\n\n   ```sh\n   eve-bench trials logs <output-dir> --harness opencode --task fix-git\n/u,
  );
  const ok = candidate([trial("ok", 1)]);
  const clean = await reportMarkdown(
    buildReport(buildManifest(config, [ok]), assessHarness(buildManifest(config, [ok]), ok)),
  );
  assert.doesNotMatch(clean, /## Diagnostics/u);
});

test("trials.logs lists a run and renders one trial's tails, failures, and files; the CLI matches", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "eve-diag-logs-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const result = candidate([
    trial("fix-git", 1, { reward: 0 }),
    trial("regex-log", 1, {
      reward: null,
      error: "worker exited 23",
      agent: { status: "failed", exitCode: 23, durationMs: 3 },
    }),
  ]);
  await mkdir(join(output, "jobs/eve"), { recursive: true });
  await writeFile(join(output, "jobs/eve/result.json"), JSON.stringify(result));
  await mkdir(join(output, "trials/eve/fix-git/1/agent"), { recursive: true });
  await writeFile(join(output, "trials/eve/fix-git/1/phase"), "verifier\n");
  await writeFile(
    join(output, "trials/eve/fix-git/1/agent.log"),
    Array.from({ length: 100 }, (_, i) => `agent ${i + 1}`).join("\n") + "\n",
  );
  await writeFile(
    join(output, "trials/eve/fix-git/1/verifier.log"),
    "FAIL test_one\nexpected 2 got 3\n",
  );
  await writeFile(
    join(output, "trials/eve/fix-git/1/agent/events.ndjson"),
    [
      JSON.stringify({ type: "turn.started" }),
      "not json",
      JSON.stringify({ type: "turn.failed", error: { message: "model refused" } }),
      JSON.stringify({ type: "session.failed", message: "budget exhausted" }),
    ].join("\n") + "\n",
  );
  await writeFile(
    join(output, "trials/eve/fix-git/1/agent/result.json"),
    JSON.stringify({ failure: { message: "exit 2" } }),
  );

  const listing = await app.trials.logs({ run: output });
  assert.deepEqual(listing.trials, [
    { harness: "eve", task: "fix-git", attempt: 1, status: "unresolved", error: null },
    {
      harness: "eve",
      task: "regex-log",
      attempt: 1,
      status: "incomplete",
      error: "worker exited 23",
    },
  ]);
  const logs = await app.trials.logs({ run: output, task: "fix-git", tail: 3 });
  assert.deepEqual(logs.trial, {
    harness: "eve",
    task: "fix-git",
    attempt: 1,
    directory: "trials/eve/fix-git/1",
  });
  assert.equal(logs.status, "unresolved");
  assert.equal(logs.phase, "verifier");
  assert.deepEqual(logs.agentTail, ["agent 98", "agent 99", "agent 100"]);
  assert.deepEqual(logs.verifierTail, ["FAIL test_one", "expected 2 got 3"]);
  assert.deepEqual(logs.failures, [
    { type: "turn.failed", message: "model refused" },
    { type: "session.failed", message: "budget exhausted" },
    { type: "agent.result", message: "exit 2" },
  ]);
  assert.deepEqual(logs.files.map((file) => file.path).sort(), [
    "agent.log",
    "agent/events.ndjson",
    "agent/result.json",
    "phase",
    "verifier.log",
  ]);
  const missing = await app.trials.logs({ run: output, task: "regex-log" });
  assert.equal(missing.status, "incomplete");
  assert.equal(missing.error, "worker exited 23");
  assert.deepEqual(missing.files, []);
  await assert.rejects(app.trials.logs({ run: output, task: "nope" }), /Unknown task/u);
  await assert.rejects(app.trials.logs({ run: output, task: "../etc" }), /Unknown task/u);

  const cli = (...args) =>
    exec(process.execPath, ["src/surfaces/cli.ts", "trials", "logs", output, ...args]).then(
      (r) => r.stdout,
    );
  assert.match(
    await cli(),
    /^fix-git#1  unresolved\nregex-log#1  incomplete  worker exited 23\n?$/u,
  );
  const text = await cli("--task", "fix-git", "--tail", "3");
  assert.match(
    text,
    /^trial: eve\/fix-git#1  unresolved\nphase: verifier\nerror: —\nfiles: agent\/events\.ndjson \(\d+ bytes\), /u,
  );
  assert.match(
    text,
    /--- agent \(last 3 lines\)\nagent 98\nagent 99\nagent 100\n\n--- failures\nturn\.failed: model refused\nsession\.failed: budget exhausted\nagent\.result: exit 2\n\n--- verifier \(last 2 lines\)\nFAIL test_one\nexpected 2 got 3/u,
  );
});

test("diagnostics add the tested revision's losses, merging them into trials already listed", () => {
  const trialOf = (task, reward, ms, tokens) => ({
    task,
    attempt: 1,
    harness: "x",
    model: "m",
    reward,
    agent: { status: "completed", exitCode: 0, durationMs: ms },
    verifier: { status: "completed", exitCode: 0, durationMs: 1 },
    usage: { inputTokens: tokens, outputTokens: 1, cachedTokens: 0, costUsd: 0 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  });
  const col = (label, harness, trials, role) => ({
    label,
    role,
    result: { harness, trials: trials.map((trial) => ({ ...trial, harness })) },
  });
  const columns = [
    col("eve@abc1234", "eve", [trialOf("zero", 0, 10, 10), trialOf("slow", 1, 90, 900)], "current"),
    col("opencode", "opencode", [trialOf("zero", 1, 10, 10), trialOf("slow", 1, 30, 100)], "live"),
  ];
  const listed = [
    {
      harness: "eve",
      task: "zero",
      attempt: 1,
      status: "reward 0",
      directory: "trials/eve/zero/1",
      files: ["agent.log"],
      error: null,
      note: null,
    },
  ];
  const entries = diagnosticEntries(listed, columns);
  assert.deepEqual(
    entries.map((entry) => [entry.harness, entry.task, entry.status]),
    [
      ["eve", "zero", "reward 0; lost to opencode"],
      ["eve", "slow", "slower and more tokens than opencode"],
    ],
  );
  assert.equal(listed[0].status, "reward 0", "the collected entries are not mutated");
  assert.deepEqual(
    diagnosticEntries(
      listed,
      columns.map((column) => ({ ...column, role: "live" })),
    ).map((entry) => entry.status),
    ["reward 0"],
    "no tested revision, no losses",
  );
});

test("the investigate hint exists only with complete GitHub run metadata", () => {
  assert.deepEqual(
    investigateHint({
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "vercel/eve",
      GITHUB_RUN_ID: "123",
    }),
    {
      url: "https://github.com/vercel/eve/actions/runs/123",
      command: "eve-bench trials logs https://github.com/vercel/eve/actions/runs/123",
    },
  );
  assert.equal(
    investigateHint({
      GITHUB_SERVER_URL: "https://github.com/",
      GITHUB_REPOSITORY: "vercel/eve",
      GITHUB_RUN_ID: "123",
    }).url,
    "https://github.com/vercel/eve/actions/runs/123",
  );
  assert.equal(investigateHint({}), null);
  assert.equal(investigateHint({ GITHUB_REPOSITORY: "vercel/eve", GITHUB_RUN_ID: "123" }), null);
  assert.equal(
    investigateHint({ GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "vercel/eve" }),
    null,
  );
  assert.equal(
    investigateHint({
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "vercel/eve",
      GITHUB_RUN_ID: "x;rm",
    }),
    null,
  );
});

const investigateResult = candidate([
  trial("fix-git", 1, { reward: 0 }),
  trial("regex-log", 1),
  trial("regex-log", 2, { reward: 0 }),
]);

test("each diagnostic carries a full trials logs command: the CI run URL in Actions, the output directory locally", async () => {
  const manifest = buildManifest(config, [investigateResult]);
  const diagnostics = [
    {
      harness: "eve",
      task: "fix-git",
      attempt: 1,
      status: "reward 0",
      directory: "trials/eve/fix-git/1",
      files: ["agent.log"],
      error: null,
      note: null,
    },
    {
      harness: "eve",
      task: "regex-log",
      attempt: 2,
      status: "reward 0",
      directory: "trials/eve/regex-log/2",
      files: [],
      error: null,
      note: null,
    },
  ];
  const base = {
    ...buildReport(manifest, assessHarness(manifest, investigateResult)),
    diagnostics,
  };
  const ci = await reportMarkdown({
    ...base,
    investigate: investigateHint({
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "vercel/eve",
      GITHUB_RUN_ID: "123",
    }),
  });
  assert.match(
    ci,
    /## Diagnostics\n\n1\. fix-git#1 \(reward 0\)\n\n   ```sh\n   eve-bench trials logs https:\/\/github\.com\/vercel\/eve\/actions\/runs\/123 --harness eve --task fix-git\n   ```\n\n2\. regex-log#2 \(reward 0\)\n\n   No logs captured\.\n\n   ```sh\n   eve-bench trials logs https:\/\/github\.com\/vercel\/eve\/actions\/runs\/123 --harness eve --task regex-log --attempt 2\n   ```\n/u,
  );
  const local = await reportMarkdown({
    ...base,
    investigate: { command: "eve-bench trials logs /tmp/out" },
  });
  assert.match(
    local,
    /1\. fix-git#1 \(reward 0\)\n\n   ```sh\n   eve-bench trials logs \/tmp\/out --harness eve --task fix-git\n/u,
  );
});

test("trials.logs accepts a run URL through an injected downloader and reports gh problems precisely", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "eve-investigate-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  });
  const downloads = [];
  const download = async (reference, destination, artifact) => {
    downloads.push([reference.url, artifact]);
    if (reference.id === "404")
      throw new RunDownloadError(
        "Run 404 has no benchmark artifact (it may still be running, or artifacts expired).",
      );
    await mkdir(join(destination, "swe-lean-eve", "jobs", "eve"), { recursive: true });
    await writeFile(
      join(destination, "swe-lean-eve", "jobs", "eve", "result.json"),
      JSON.stringify(investigateResult),
    );
    await mkdir(join(destination, "swe-lean-eve", "trials", "eve", "fix-git", "1"), {
      recursive: true,
    });
    await writeFile(
      join(destination, "swe-lean-eve", "trials", "eve", "fix-git", "1", "agent.log"),
      "from ci\n",
    );
  };
  const localApp = createApp(
    defineApp({
      name: "t",
      version: "0",
      description: "t",
      capabilities: { trials: { logs: createTrialsLogsCapability(download) } },
    }),
  );
  const url = "https://github.com/vercel/eve/actions/runs/123";
  const listing = await localApp.trials.logs({ run: url });
  assert.deepEqual(
    listing.trials.map((entry) => [entry.harness, entry.task, entry.attempt, entry.status]),
    [
      ["eve", "fix-git", 1, "unresolved"],
      ["eve", "regex-log", 1, "resolved"],
      ["eve", "regex-log", 2, "unresolved"],
    ],
  );
  const logs = await localApp.trials.logs({ run: `${url}/attempts/2`, task: "fix-git" });
  assert.deepEqual(logs.agentTail, ["from ci"]);
  assert.equal(logs.trial.directory, "swe-lean-eve/trials/eve/fix-git/1");
  assert.deepEqual(downloads, [[url, undefined]], "the second call is served from the cache");
  await localApp.trials.logs({ run: url, artifact: "swe-lean-eve" });
  assert.deepEqual(downloads[1], [url, "swe-lean-eve"]);
  await assert.rejects(
    localApp.trials.logs({ run: "https://github.com/vercel/eve/actions/runs/404" }),
    (error) =>
      RunnerErrors.RUN_UNAVAILABLE.is(error) &&
      /Run 404 has no benchmark artifact/u.test(error.data?.reason ?? ""),
  );
});
