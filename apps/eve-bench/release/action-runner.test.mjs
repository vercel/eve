// oxlint-disable no-control-regex
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildManifest,
  buildReport,
  harnessRequest,
  assessHarness,
  checkCompatibility,
  exitReason,
  failureDigest,
  reportMarkdown,
  run,
  sandboxBackendOptions,
  templateDisposition,
  validateConfig,
  createProgressRenderer,
  fitToRows,
  formatAge,
  renderHeader,
  renderProgress,
  summarize,
  truncateToWidth,
} from "./action-runner.mjs";

test("frame lines are cut to the terminal width so log-update never wraps them", () => {
  const visible = (text) => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
  assert.equal(truncateToWidth("short", 40), "short");
  assert.equal(truncateToWidth("x".repeat(39), 40), "x".repeat(39));
  const cut = truncateToWidth(`  \u001b[2m$ bash ${"y".repeat(100)}\u001b[22m`, 40);
  assert.equal(visible(cut).length, 39);
  assert.ok(visible(cut).endsWith("…"));
  assert.ok(cut.endsWith("\u001b[0m"), "style closed after the cut");
  assert.equal(
    truncateToWidth("⠋ ↑↓ ✓".repeat(10), 12).replaceAll(/\u001b\[0m/gu, ""),
    "⠋ ↑↓ ✓⠋ ↑↓…",
  );

  const chunks = [];
  const stream = {
    isTTY: true,
    columns: 50,
    rows: 40,
    write(text) {
      chunks.push(text);
      return true;
    },
  };
  const renderer = createProgressRenderer({ stream, frameMs: 1000 });
  renderer.update({
    state: "running",
    total: 1,
    done: 0,
    trials: [
      {
        task: "a",
        attempt: 1,
        phase: "agent running",
        phaseStartedAt: new Date().toISOString(),
        line: `$ bash ${"z".repeat(200)}`,
      },
    ],
  });
  renderer.done();
  const lines = visible(chunks.join("")).split("\n");
  assert.ok(
    lines.every((line) => line.length < 50),
    `widest line ${Math.max(...lines.map((line) => line.length))}`,
  );
});

test("frame is fitted to the terminal height: older completed rows, then command lines, then running rows are shed", () => {
  const completed = [
    "",
    "completed 6/16:",
    ...Array.from({ length: 6 }, (_, i) => `✓ done-${i}#1  resolved`),
  ];
  const running = [
    "",
    "running 8/8:",
    ...Array.from({ length: 8 }, (_, i) => [
      `⠋ run-${i}#1  agent running 10s`,
      `  $ bash cmd-${i}`,
    ]).flat(),
  ];
  const lines = ["status: running", ...completed, ...running];
  assert.deepEqual(fitToRows(lines, 100), lines);
  const fitted = fitToRows(lines, 20);
  assert.ok(fitted.length <= 19, `fitted to ${fitted.length} lines`);
  assert.equal(fitted[0], "status: running");
  assert.ok(fitted.includes("completed 6/16:"));
  assert.ok(fitted.some((line) => line.includes("earlier completed hidden")));
  assert.ok(fitted.includes("✓ done-5#1  resolved"), "newest completed row survives");
  assert.ok(fitted.includes("running 8/8:"));
  assert.ok(
    !fitted.some((line) => line.startsWith("  $ bash")),
    "command lines shed before running rows",
  );
  assert.ok(fitted.includes("⠋ run-0#1  agent running 10s"));
  const tiny = fitToRows(lines, 8);
  assert.ok(tiny.length <= 7);
  assert.ok(tiny.some((line) => line.includes("more running")));
});
import { diffJobs, formatReport, renderTaskTable } from "../src/core/report.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { selectTasks } from "../src/options.ts";
import { claudeCodeSettings } from "../src/harnesses/claude-code.ts";
import { NODE_VERSION } from "../src/harnesses/node-runtime.ts";
import { hermesSettings } from "../src/harnesses/hermes.ts";
import { publishComment } from "./github-publication.mjs";
import "./action-runner-store-tests.mjs";
import { FIXTURE_MODEL_VERSION, fixtureModelVersion } from "./test-fixtures.mjs";
import "./action-runner-diagnostics-tests.mjs";
import "./action-runner-harnesses-tests.mjs";
import "./action-runner-investigate-tests.mjs";

const shaA = "a".repeat(40),
  shaB = "b".repeat(40);
const exec = promisify(execFile);
const base = {
  harness: "eve",
  eve: "",
  agentRef: shaA,
  agentRepository: "example/agents",
  agentPaths: '["packages/agent"]',
  model: "openai/test",
  dataset: "terminal-bench-2.0",
  task: "fix-git",
  attempts: "1",
  concurrency: "2",
  nativeBuild: "false",
  output: "results",
  runnerRevision: shaB,
};
const provenance = (revision, run = "1") => ({
  runner: { repository: "https://github.com/vercel-labs/eve-bench.git", revision: shaB },
  source: { repository: "example/agents", revision, path: "packages/agent" },
  run: {
    repository: "example/agents",
    id: run,
    attempt: 1,
    url: `https://github.com/example/agents/actions/runs/${run}`,
  },
  execution: {
    attempts: 1,
    concurrency: 2,
    nativeBuild: false,
    topology: "sandbox-per-trial",
    snapshot: true,
    vcpus: 4,
  },
  modelVersion: FIXTURE_MODEL_VERSION,
  // Realistic eve bundle provenance: build keys and source hashes change with every agent revision.
  harness: {
    key: `bundle-${revision.slice(0, 8)}`,
    source: {
      gitSha: revision,
      agentSha256: `agent-${revision.slice(0, 8)}`,
      extensionSha256: "ext",
      eveDistSha256: "dist",
    },
    model: "openai/test",
    reasoning: "high",
    workerModel: "eve authored default",
    nodeVersion: NODE_VERSION,
    adapterSha256: `adapter-${run}`,
  },
  harnessSettings: {
    reasoning: "high",
    workerModel: "eve authored default",
    nodeVersion: NODE_VERSION,
  },
  verifiers: { "fix-git": "sha256:fixture" },
});
function result(revision = shaA, reward = 1) {
  return {
    job: "candidate",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    harness: "eve",
    model: "openai/test",
    trials: [
      {
        task: "fix-git",
        attempt: 1,
        harness: "eve",
        model: "openai/test",
        reward,
        agent: { status: "completed", exitCode: 0, durationMs: 1 },
        verifier: { status: "completed", exitCode: 0, durationMs: 1 },
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:00:01.000Z",
      },
    ],
    summary: { tasks: 1, attempts: 1, resolved: reward >= 1 ? 1 : 0, meanReward: reward },
    provenance: provenance(revision),
  };
}

test("reports identify which harness, model, dataset, and runner were run", async () => {
  for (const harness of ["eve", "codex", "opencode"]) {
    const candidate = { ...result(), harness };
    const manifest = buildManifest(
      validateConfig({
        ...base,
        harness,
        ...(harness === "eve" ? {} : { agentRef: "", agentRepository: "", agentPaths: "" }),
      }),
      [candidate],
    );
    const markdown = await reportMarkdown(
      buildReport(manifest, assessHarness(manifest, candidate)),
    );
    assert.match(markdown, new RegExp(`Harness: ${harness}`));
    assert.match(markdown, /\nModel: openai\/test \(released 2026-01-01\)\n/u);
    assert.match(markdown, /\nDataset: terminal-bench@2\.0\n/u);
    assert.match(markdown, new RegExp(`\\nRunner: ${shaB}\\n`, "u"));
  }
});

test("template reuse flags are validated, keyed from config, and surface in manifest and report", async () => {
  assert.equal(validateConfig(base).template, undefined);
  assert.equal(validateConfig(base).keepTemplate, false);
  const config = validateConfig({
    ...base,
    execution: "vercel-sandbox",
    template: "snap_abc123",
    keepTemplate: "true",
  });
  assert.equal(config.template, "snap_abc123");
  assert.equal(config.keepTemplate, true);
  assert.throws(
    () => validateConfig({ ...base, execution: "local", template: "snap_abc123" }),
    /require vercel-sandbox execution/u,
  );
  assert.throws(
    () => validateConfig({ ...base, execution: "vercel-sandbox", keepTemplate: "maybe" }),
    /keep-template must be true or false/u,
  );
  assert.throws(
    () => validateConfig({ ...base, execution: "vercel-sandbox", template: "snap with spaces" }),
    /snapshot ID/u,
  );
  const key = "k".repeat(64);
  const options = sandboxBackendOptions(config, "/tmp/action", {});
  // The backend alone computes and validates the key against the kept template sandbox's tag.
  assert.deepEqual(options.template, { snapshotId: "snap_abc123" });
  assert.equal(options.keepTemplate, true);
  assert.equal(sandboxBackendOptions(validateConfig(base), "/tmp/action", {}).template, undefined);
  assert.equal(sandboxBackendOptions(validateConfig(base), "/tmp/action", {}).keepTemplate, false);

  for (const [template, disposition] of [
    [{ snapshotId: "snap_abc123", key, reused: true, kept: true }, "reused"],
    [{ snapshotId: "snap_abc123", key, reused: false, kept: true }, "created, kept"],
    [{ snapshotId: "snap_abc123", key, reused: false, kept: false }, "created, deleted"],
  ]) {
    assert.equal(templateDisposition(template), disposition);
    const candidate = result();
    candidate.provenance.execution.template = template;
    const manifest = buildManifest(config, [candidate]);
    assert.deepEqual(manifest.template, template);
    const markdown = await reportMarkdown(
      buildReport(manifest, assessHarness(manifest, candidate)),
    );
    assert.ok(markdown.includes(`\nTemplate: snap\\_abc123 (${disposition})\n`), markdown);
    // The snapshot id is informational: a baseline built from another template stays comparable.
    const baseline = result("c".repeat(40));
    baseline.provenance.execution.template = {
      snapshotId: "snap_other",
      key: "0".repeat(64),
      reused: false,
      kept: false,
    };
    assert.deepEqual(checkCompatibility(baseline, candidate), { compatible: true, issues: [] });
  }
  const plain = buildManifest(config, [result()]);
  assert.equal(plain.template, null);
  assert.doesNotMatch(
    await reportMarkdown(buildReport(plain, assessHarness(plain, result()))),
    /\nTemplate:/u,
  );
});

test("vcpus is validated and flows to the manifest and Sandbox options", () => {
  assert.equal(validateConfig(base).vcpus, 4);
  assert.equal(validateConfig({ ...base, vcpus: "2" }).vcpus, 2);
  assert.throws(
    () => validateConfig({ ...base, vcpus: "0" }),
    /vcpus must be an integer from 1 to 8/u,
  );
  assert.throws(
    () => validateConfig({ ...base, vcpus: "9" }),
    /vcpus must be an integer from 1 to 8/u,
  );
  const config = validateConfig({ ...base, vcpus: "2" });
  assert.equal(buildManifest(config, [result()]).vcpus, 2);
  assert.equal(sandboxBackendOptions(config, "/tmp/action", {}).vcpus, 2);
});

test("agent-paths accepts a single path as a JSON array or plain string", () => {
  const config = validateConfig({
    ...base,
    harness: "eve",
    agentPaths: '["packages/eve"]',
  });
  assert.equal(config.agentPath, "packages/eve");
  assert.deepEqual(config.agentPaths, ["packages/eve"]);
  const plain = validateConfig({ ...base, harness: "eve", agentPaths: "packages/eve" });
  assert.equal(plain.agentPath, "packages/eve");
  assert.throws(
    () => validateConfig({ ...base, agentPaths: '["a","b"]' }),
    /single agent directory/u,
  );
});

test("cohort selection is authoritative over the action dataset default", () => {
  const config = validateConfig({ ...base, dataset: "swe-lean", cohort: "smoke" });
  const request = harnessRequest(config, "eve", { lock: {}, tasks: [], taskDirs: [] }, "job");
  assert.equal(request.cohort, "smoke");
  assert.equal(request.dataset, undefined);
  const cohortOnly = validateConfig({ ...base, dataset: "", cohort: "smoke" });
  assert.equal(cohortOnly.cohort, "smoke");
  assert.throws(
    () => validateConfig({ ...base, dataset: "", cohort: "" }),
    /dataset or cohort is required/u,
  );
});

test("requires a consumer-selected model and preserves explicit choices", () => {
  const { model: _model, ...withoutModel } = base;
  assert.throws(() => validateConfig(withoutModel), /model is required/u);
  for (const model of [undefined, null, ""]) {
    assert.throws(() => validateConfig({ ...base, model }), /model is required/u);
  }
  for (const model of [base.model, "other/model"]) {
    const config = validateConfig({ ...base, model });
    assert.equal(config.model, model);
    assert.equal(harnessRequest(config, "eve", {}, "candidate").model, model);
    assert.equal(buildManifest(config, [result()]).model, model);
  }
  const oracle = { ...base, harness: "oracle", agentRef: "", agentRepository: "", agentPaths: "" };
  assert.equal(validateConfig({ ...oracle, model: "none" }).model, "none");
  assert.throws(() => validateConfig({ ...oracle, model: undefined }), /model is required/u);
});

test("validates immutable, separate source and runner revisions", () => {
  const config = validateConfig(base);
  assert.equal(config.agentRef, shaA);
  assert.equal(config.runnerRevision, shaB);
  assert.throws(() => validateConfig({ ...base, agentRef: "main" }), /immutable/u);
  assert.throws(() => validateConfig({ ...base, runnerRevision: "main" }), /runner-revision/u);
  assert.throws(
    () => validateConfig({ ...base, agentPaths: '["../agent"]' }),
    /within the source repository/u,
  );
});

test("action backend archives its checkout and scopes the caller token to the agent source", () => {
  const config = validateConfig(base);
  const options = sandboxBackendOptions(config, "/actions/eve-bench", {
    EVE_BENCH_CALLER_SOURCE_TOKEN: "caller-repository-token",
    EVE_BENCH_SANDBOX_SOURCE_TOKEN: "runner-token-must-be-ignored",
    VERCEL_TEAM_ID: "team_fixture",
    VERCEL_PROJECT_ID: "prj_fixture",
    VERCEL_TOKEN: "vercel-token",
  });
  assert.deepEqual(options.runnerArchive, { checkout: "/actions/eve-bench", requireHead: true });
  assert.equal(options.agentSource.token, "caller-repository-token");
  assert.equal(JSON.stringify(options).includes("runner-token-must-be-ignored"), false);
  assert.equal(options.vcpus, 4);
  assert.equal(options.token, "vercel-token");
});

for (const concurrency of [1, 4, 8, 16]) {
  test(`action allocates 4 vCPUs per Sandbox at concurrency ${concurrency}`, () => {
    const config = validateConfig({ ...base, concurrency: String(concurrency) });
    assert.equal(sandboxBackendOptions(config, "/actions/eve-bench", {}).vcpus, 4);
  });
}

test("manifest records per-trial Sandbox topology and parent execution settings", () => {
  const config = validateConfig({ ...base, attempts: "3", concurrency: "8" });
  const manifest = buildManifest(config, [result()]);
  assert.equal(manifest.executionTopology, "vercel-sandbox-per-trial");
  assert.equal(manifest.attempts, 3);
  assert.equal(manifest.concurrency, 8);
});

test("candidate request preserves parent attempts and the active Sandbox limit", () => {
  const config = validateConfig({ ...base, attempts: "3", concurrency: "8" });
  const selection = {
    lock: { name: "terminal-bench", version: "2.0", sources: [] },
    tasks: ["fix-git"],
    taskDirs: [],
  };
  const request = harnessRequest(config, "eve", selection, "candidate-job");
  assert.equal(request.job, "candidate-job");
  assert.equal(request.attempts, 3);
  assert.equal(request.concurrency, 8);
  assert.deepEqual(request.tasks, ["fix-git"]);
  assert.throws(() => validateConfig({ ...base, concurrency: "17" }), /1 to 16/u);
});

test("compatibility checks provenance, coverage, settings, attempts, and preserves legitimate zero", () => {
  const baseline = result("c".repeat(40), 0);
  const candidate = result(shaA, 0);
  assert.deepEqual(checkCompatibility(baseline, candidate), { compatible: true, issues: [] });
  const differentConcurrency = structuredClone(baseline);
  differentConcurrency.provenance.execution.concurrency = 16;
  assert.deepEqual(checkCompatibility(differentConcurrency, candidate), {
    compatible: true,
    issues: [],
  });
  for (const key of ["attempts", "nativeBuild", "topology", "snapshot", "vcpus"]) {
    const incompatibleExecution = structuredClone(baseline);
    incompatibleExecution.provenance.execution[key] =
      key === "topology" ? "other" : key === "nativeBuild" ? true : 99;
    assert.match(
      checkCompatibility(incompatibleExecution, candidate).issues.join(" "),
      new RegExp(`execution ${key} differs`, "u"),
    );
  }
  const incomplete = structuredClone(baseline);
  incomplete.trials[0].reward = null;
  assert.match(
    checkCompatibility(incomplete, candidate).issues.join(" "),
    /incomplete measurement/u,
  );
  // A failed agent is a measured outcome once it reached the model, by usage or by the harness's own signal.
  const failedAfterModel = structuredClone(baseline);
  failedAfterModel.trials[0].agent = { status: "failed", exitCode: 1, durationMs: 5 };
  failedAfterModel.trials[0].usage = { inputTokens: 10, outputTokens: 1, cachedTokens: 0 };
  assert.deepEqual(checkCompatibility(failedAfterModel, candidate), {
    compatible: true,
    issues: [],
  });
  const signalled = structuredClone(failedAfterModel);
  delete signalled.trials[0].usage;
  signalled.trials[0].reachedModel = true;
  assert.deepEqual(checkCompatibility(signalled, candidate), { compatible: true, issues: [] });
  const beforeModel = structuredClone(signalled);
  delete beforeModel.trials[0].reachedModel;
  assert.deepEqual(checkCompatibility(beforeModel, candidate).issues, [
    `baseline has invalid agent outcome ${beforeModel.trials[0].task}#1`,
  ]);
  const missing = structuredClone(baseline);
  missing.trials = [];
  assert.match(checkCompatibility(missing, candidate).issues.join(" "), /missing fix-git#1/u);
  const settings = structuredClone(baseline);
  settings.provenance.harnessSettings.reasoning = "low";
  assert.match(
    checkCompatibility(settings, candidate).issues.join(" "),
    /harness settings differ/u,
  );
  const unrecorded = structuredClone(baseline);
  delete unrecorded.provenance.harnessSettings;
  assert.match(
    checkCompatibility(unrecorded, candidate).issues.join(" "),
    /harness settings are not recorded/u,
  );
  const verifier = structuredClone(baseline);
  verifier.provenance.verifiers["fix-git"] = "sha256:other";
  assert.match(checkCompatibility(verifier, candidate).issues.join(" "), /verifier identity/u);
  const subjectBase = structuredClone(baseline);
  subjectBase.provenance.subjectEve = { spec: "https://pkg.eve.dev/base/eve.tgz" };
  const subjectHead = structuredClone(candidate);
  subjectHead.provenance.subjectEve = { spec: "https://pkg.eve.dev/head/eve.tgz" };
  assert.deepEqual(checkCompatibility(subjectBase, subjectHead), { compatible: true, issues: [] });
  assert.match(
    checkCompatibility(subjectBase, candidate).issues.join(" "),
    /subject eve provenance mismatch/u,
  );
});

test("baselines compare declared harness settings only: build keys, source hashes, runner revision, and timings may differ", () => {
  const candidate = result(shaA, 1);
  const baseline = result("c".repeat(40), 1);
  baseline.provenance.runner.revision = "9".repeat(40);
  baseline.provenance.harness = {
    ...baseline.provenance.harness,
    key: "other-key",
    adapterSha256: "other-adapter",
    source: {
      gitSha: "c".repeat(40),
      agentSha256: "other-agent",
      extensionSha256: "other-ext",
      eveDistSha256: "other-dist",
    },
    hostPrepareMs: 12_345,
    containerInstallMs: 0,
  };
  assert.deepEqual(checkCompatibility(baseline, candidate), { compatible: true, issues: [] });
  assert.equal(
    checkCompatibility(baseline, {
      ...candidate,
      provenance: { ...candidate.provenance, run: undefined },
    }).compatible,
    true,
  );
  for (const [key, value] of [
    ["reasoning", "low"],
    ["workerModel", "other"],
    ["nodeVersion", "22.0.0"],
    ["version", "1.0.0"],
  ]) {
    const changed = structuredClone(baseline);
    changed.provenance.harnessSettings[key] = value;
    const was = baseline.provenance.harnessSettings[key];
    assert.deepEqual(checkCompatibility(changed, candidate).issues, [
      `harness settings differ (${key}: baseline ${JSON.stringify(value)}, candidate ${was === undefined ? "unset" : JSON.stringify(was)})`,
    ]);
  }
  // Results recorded before runnerProtocol existed lack the key and name it.
  const protocol = structuredClone(candidate);
  protocol.provenance.harnessSettings = {
    ...protocol.provenance.harnessSettings,
    runnerProtocol: 1,
  };
  assert.deepEqual(checkCompatibility(baseline, protocol).issues, [
    "harness settings differ (runnerProtocol: baseline unset, candidate 1)",
  ]);
});

test("claude-code and hermes baselines stay compatible across reasoning levels they do not apply", () => {
  for (const [harness, settings, before] of [
    [
      "claude-code",
      claudeCodeSettings("2.1.267"),
      { version: "2.1.267", nodeVersion: NODE_VERSION },
    ],
    [
      "hermes",
      hermesSettings("0.19.0"),
      { version: "0.19.0", release: "v2026.7.20", pythonVersion: "3.13" },
    ],
  ]) {
    const at = (revision, harnessSettings) => {
      const value = { ...result(revision, 1), harness };
      value.trials = value.trials.map((trial) => ({ ...trial, harness }));
      value.provenance.harnessSettings = harnessSettings;
      return value;
    };
    // The settings take no level, so a low run and a high run record the same thing.
    assert.deepEqual(checkCompatibility(at("c".repeat(40), settings), at(shaA, settings)), {
      compatible: true,
      issues: [],
    });
    // Results recorded before input/output token totals changed meaning are not comparable.
    assert.deepEqual(checkCompatibility(at("c".repeat(40), before), at(shaA, settings)).issues, [
      "harness settings differ (usageSemantics: baseline unset, candidate 2)",
    ]);
  }
});

test("a baseline at another model release, or with no recorded release, is incompatible", () => {
  const candidate = result(shaA, 0);
  assert.deepEqual(checkCompatibility(result("c".repeat(40), 0), candidate), {
    compatible: true,
    issues: [],
  });
  const newer = result("c".repeat(40), 0);
  newer.provenance.modelVersion = { ...FIXTURE_MODEL_VERSION, released: "2026-11-01" };
  assert.deepEqual(checkCompatibility(newer, candidate).issues, ["model version differs"]);
  const unrecorded = result("c".repeat(40), 0);
  delete unrecorded.provenance.modelVersion;
  assert.deepEqual(checkCompatibility(unrecorded, candidate).issues, [
    "baseline model version is not recorded",
  ]);
});

test("saved baseline comparisons reject failed agents with finite zero rewards", () => {
  const candidate = result(shaA, 0);
  for (const status of ["failed", "skipped"]) {
    const invalid = result("c".repeat(40), 0);
    invalid.trials[0].agent.status = status;
    assert.equal(checkCompatibility(invalid, candidate).compatible, false);
    assert.equal(checkCompatibility(candidate, invalid).compatible, false);
  }
  const timedOut = result("c".repeat(40), 0);
  timedOut.trials[0].agent.status = "timeout";
  assert.equal(checkCompatibility(timedOut, candidate).compatible, true);
});

test("candidate-only reports label errored trials incomplete instead of scoring them zero", async () => {
  const errored = result(shaA, null);
  const manifest = buildManifest(validateConfig(base), [errored]);
  errored.trials[0].error = "docker run exit 125";
  errored.summary = { tasks: 1, attempts: 1, resolved: 0, meanReward: 0 };
  const report = buildReport(manifest, assessHarness(manifest, errored));
  assert.equal(report.status, "incomplete");
  assert.deepEqual(report.issues, ["eve measurement fix-git#1 is incomplete: docker run exit 125"]);
  const markdown = await reportMarkdown(report);
  assert.match(markdown, /\| fix-git \| 1 \| 0 \| 1 \| n\/a \(incomplete\) \|/u);
  assert.doesNotMatch(markdown, /0\.000/u);
  const zero = buildReport(manifest, assessHarness(manifest, result(shaA, 0)));
  assert.equal(zero.status, "measured");
  assert.deepEqual(zero.issues, []);
});

test("model version is a baseline control only for a named model", () => {
  const authored = (revision) => {
    const saved = result(revision);
    saved.model = "none";
    for (const trial of saved.trials) trial.model = "none";
    delete saved.provenance.modelVersion;
    return saved;
  };
  assert.deepEqual(checkCompatibility(authored("c".repeat(40)), authored()), {
    compatible: true,
    issues: [],
  });
  const unrecorded = result("c".repeat(40));
  delete unrecorded.provenance.modelVersion;
  assert.match(
    checkCompatibility(unrecorded, result()).issues.join("\n"),
    /baseline model version is not recorded/u,
  );
});

test("reports absent and incompatible stored baselines without deltas", async () => {
  const config = validateConfig(base);
  const candidate = result();
  const manifest = buildManifest(config, [candidate], {
    status: "resolved",
    baselines: {},
    references: [],
    issues: [],
    published: {},
  });
  const none = buildReport(manifest, assessHarness(manifest, candidate));
  assert.equal(none.status, "measured");
  assert.match(
    await reportMarkdown({
      ...none,
      store: { status: "resolved", baseline: null, references: [], issues: [], published: null },
    }),
    /- Baseline \(eve\): none yet\n- References: none yet/u,
  );
  const baseline = result("c".repeat(40));
  baseline.model = "other";
  const compatibility = checkCompatibility(baseline, candidate);
  const incompatible = buildReport(
    manifest,
    assessHarness(
      manifest,
      candidate,
      baseline,
      [{ task: "fix-git", base: 1, candidate: 1, delta: 0 }],
      compatibility,
    ),
  );
  // A stored baseline never changes the live verdict; its mismatch is a note.
  assert.equal(incompatible.status, "measured");
  assert.equal(incompatible.assessments["eve"].deltas, null);
  const markdown = await reportMarkdown(incompatible);
  assert.match(markdown, /Status: \*\*measured\*\*/u);
  assert.match(markdown, /eve baseline not compared: model\/settings differ/u);
  assert.doesNotMatch(markdown, /\| Baseline \| Candidate \| Delta \|/u);
  assert.match(markdown, /Input tokens \(total\)/u);
});

test("candidate Markdown uses the same per-task columns and values as the CLI", async () => {
  const candidate = result();
  candidate.trials[0].sessionMetrics = [{ toolCallsPerTurn: [0, 4] }];
  candidate.trials[0].usage = { inputTokens: 15, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
  candidate.trials.push({
    ...candidate.trials[0],
    task: "a-task",
    reward: 0,
    sessionMetrics: undefined,
    usage: undefined,
  });
  candidate.provenance.verifiers["a-task"] = "sha256:fixture";
  const report = buildReport(
    buildManifest(validateConfig(base), [candidate]),
    assessHarness(buildManifest(validateConfig(base), [candidate]), candidate),
  );
  const markdown = await reportMarkdown(report);
  const consoleReport = formatReport(candidate, "console");
  assert.ok(markdown.includes(renderTaskTable(candidate, "markdown")));
  for (const column of renderTaskTable(candidate, "markdown")
    .split("\n")[0]
    .split("|")
    .map((cell) => cell.trim())
    .filter(Boolean)) {
    assert.ok(consoleReport.includes(column), column);
  }
  assert.match(markdown, /\| a-task \| 1 \| 0 \| 0 \| 0\.000 \| 1 \| — \| — \| — \| — \|/u);
  assert.match(markdown, /\| fix-git \| 1 \| 1 \| 0 \| 1\.000 \| 1 \| 1 \| 2 \| 4 \| 15 \|/u);
  assert.ok(markdown.indexOf("| a-task") < markdown.indexOf("| fix-git"));
  assert.doesNotMatch(markdown, /\| Tasks \|/u);
  const root = await mkdtemp(join(tmpdir(), "eve-report-"));
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  try {
    await writeFile(join(root, "result.json"), JSON.stringify(candidate));
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(process.cwd(), "src/surfaces/cli.ts"),
      "jobs",
      "report",
      root,
    ]);
    assert.ok(stdout.includes(renderTaskTable(candidate, "console")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("comparable baseline scores retain deltas and append candidate metrics only", async () => {
  const baseline = result("c".repeat(40), 0);
  const candidate = result(shaA, 1);
  baseline.trials[0].sessionMetrics = [{ toolCallsPerTurn: [99] }];
  baseline.trials[0].usage = { inputTokens: 9999 };
  candidate.trials[0].sessionMetrics = [{ toolCallsPerTurn: [0, 2, 4] }, { toolCallsPerTurn: [8] }];
  candidate.trials[0].usage = { inputTokens: 0 };
  const config = validateConfig(base);
  const manifest = buildManifest(config, [candidate]);
  const report = buildReport(
    manifest,
    assessHarness(
      manifest,
      candidate,
      baseline,
      diffJobs(baseline, candidate),
      checkCompatibility(baseline, candidate),
    ),
  );
  const markdown = await reportMarkdown(report);
  assert.equal(report.status, "comparable");
  assert.ok(
    markdown.includes(renderTaskTable(candidate, "markdown", report.assessments["eve"].deltas)),
  );
  assert.match(
    markdown,
    /\| Task \| Baseline \| Candidate \| Delta \| Attempts \| Resolved \| Incomplete \| Latency \(median ms\)/u,
  );
  assert.match(
    markdown,
    /\| fix-git \| 0\.000 \| 1\.000 \| \+1\.000 \| 1 \| 1 \| 0 \| 1 \| 2 \| 4 \| 14 \| 0 \|/u,
  );
  assert.doesNotMatch(markdown, /9999/u);
  delete candidate.trials[0].sessionMetrics;
  delete candidate.trials[0].usage;
  assert.match(await reportMarkdown(report), /\| 1 \| — \| — \| — \| — \|/u);
});

test("release tables tolerate empty and invalid measurements and escape Markdown text", async () => {
  const candidate = result();
  const manifest = buildManifest(validateConfig(base), [candidate]);
  candidate.trials = [];
  const emptyReport = buildReport(manifest, assessHarness(manifest, candidate));
  assert.equal(emptyReport.status, "incomplete");
  const empty = await reportMarkdown(emptyReport);
  // Nothing was measured, so the summary states the failure instead of an empty task table.
  assert.match(empty, /Failed: no trial produced a result\./u);
  assert.doesNotMatch(empty, /\| fix-git \||0\.000|NaN|Infinity/u);
  candidate.trials = result().trials;
  for (const reward of [undefined, NaN, Infinity]) {
    candidate.trials[0].reward = reward;
    const report = buildReport(manifest, assessHarness(manifest, candidate));
    assert.equal(report.status, "incomplete");
    assert.match(await reportMarkdown(report), /n\/a \(incomplete\)/u);
    assert.equal(checkCompatibility(result(), candidate).compatible, false);
  }
  candidate.trials[0].task = "task|<img>*[link]`\r\n\u001b[31m";
  candidate.trials[0].error = "<script>alert(1)</script>\n*oops*";
  candidate.provenance.run.url = "javascript:alert(1)";
  const markdown = await reportMarkdown(buildReport(manifest, assessHarness(manifest, candidate)));
  assert.ok(markdown.includes("task\\|&lt;img&gt;\\*\\[link\\]\\`"));
  assert.ok(markdown.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.doesNotMatch(markdown, /<img>|<script>|[\r\u001b]|javascript:/u);
});

test("mocked Sandbox orchestration preserves candidate result and never starts a baseline", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-action-"));
  const starts = [];
  const candidate = result();
  const backend = {
    async has() {
      return false;
    },
    async start(request) {
      starts.push(request);
    },
    async status() {
      return { job: "candidate", state: "completed", done: 1, total: 1, running: [] };
    },
    async result() {
      return candidate;
    },
    async cancel() {
      return true;
    },
  };
  try {
    const report = await run(validateConfig(base), {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      pollMs: 1,
      env: {},
    });
    assert.equal(report.status, "measured");
    assert.equal(report.store.status, "unavailable");
    assert.match(
      report.issues.join("\n"),
      /result store is not configured .*no stored baselines or references/u,
    );
    assert.match(
      await readFile(join(workspace, "results/report.md"), "utf8"),
      /## Result store\n\n- Store: not configured; no stored baselines or references\.\n- Published: no/u,
    );
    assert.equal(starts.length, 1);
    assert.equal(starts[0].attempts, 1);
    assert.equal(starts[0].concurrency, 2);
    assert.deepEqual(
      JSON.parse(await readFile(join(workspace, "results/manifest.json"), "utf8")),
      report.manifest,
    );
    assert.equal(report.manifest.executionTopology, "vercel-sandbox-per-trial");
    assert.deepEqual(
      JSON.parse(await readFile(join(workspace, "results/jobs/eve/result.json"), "utf8")),
      candidate,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("external npm workspace preparation installs at the workspace root and runs the agent build", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-agent-workspace-"));
  const agent = join(root, "packages", "agent");
  await mkdir(agent, { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ private: true, workspaces: ["packages/*"] }),
  );
  await writeFile(
    join(agent, "package.json"),
    JSON.stringify({
      name: "fixture-agent",
      version: "1.0.0",
      scripts: { build: "node -e \"require('fs').writeFileSync('built.txt','ok')\"" },
    }),
  );
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  try {
    await exec(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: root },
    );
    await exec("node", [join(process.cwd(), "src/execution/prepare-agent.ts"), root, agent]);
    assert.equal(await readFile(join(agent, "built.txt"), "utf8"), "ok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local execution validates its backend and accepts prebuilt eve without Sandbox authentication", () => {
  assert.equal(
    validateConfig({ ...base, execution: "local", harness: "eve", eve: "prebuilt" }).eve,
    "prebuilt",
  );
  assert.throws(() => validateConfig({ ...base, execution: "other" }), /execution must/u);
  assert.throws(
    () => validateConfig({ ...base, prepare: "echo prepare" }),
    /prepare requires local/u,
  );
  assert.throws(
    () => validateConfig({ ...base, harness: "eve", eve: "prebuilt" }),
    /exact published version/u,
  );
});

async function localWorkspace(t) {
  const workspace = await mkdtemp(join(tmpdir(), "eve-local-action-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const agentPath = JSON.parse(base.agentPaths)[0];
  await mkdir(join(workspace, agentPath), { recursive: true });
  await exec("git", ["init", "--quiet", workspace]);
  await exec("git", [
    "-C",
    workspace,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "test fixture",
  ]);
  const { stdout } = await exec("git", ["-C", workspace, "rev-parse", "HEAD"]);
  return { workspace, agentRef: stdout.trim() };
}

test("the same action runs different dataset selections locally and publishes zero-score results", async (t) => {
  const { workspace, agentRef } = await localWorkspace(t);
  const agentPath = JSON.parse(base.agentPaths)[0];
  for (const input of [{}, { cohort: "smoke", dataset: "terminal-bench-2.0", task: "" }]) {
    const config = validateConfig({
      ...base,
      ...input,
      agentRef,
      execution: "local",
      attempts: "2",
      prepare: 'printf ready > "$BENCHMARK_OUTPUT/prepared.txt"',
    });
    const selection = await selectTasks({
      dataset: config.dataset,
      cohort: config.cohort,
      task: config.task ? [config.task] : undefined,
    });
    let candidate, request;
    const backend = {
      async start(value) {
        assert.equal(await readFile(join(workspace, "results/prepared.txt"), "utf8"), "ready");
        request = value;
        candidate = {
          ...result(agentRef, 0),
          dataset: {
            name: selection.lock.name,
            version: selection.lock.version,
            commit: "fixture",
          },
          trials: value.selection.tasks.flatMap((task) =>
            [1, 2].map((attempt) => ({
              ...result(agentRef, 0).trials[0],
              task,
              attempt,
              feedback: "Missing required filter.",
            })),
          ),
          provenance: {
            ...provenance(agentRef),
            execution: { attempts: 2, concurrency: 2, nativeBuild: false },
            verifiers: Object.fromEntries(selection.tasks.map((task) => [task, "fixture"])),
          },
        };
      },
      async status() {
        return {
          state: "completed",
          done: candidate.trials.length,
          total: candidate.trials.length,
        };
      },
      async result() {
        return candidate;
      },
      async cancel() {},
    };
    const report = await run(config, {
      workspace,
      modelVersion: fixtureModelVersion,
      backend,
      pollMs: 1,
    });
    assert.equal(report.status, "measured");
    assert.deepEqual(request.selection.tasks, selection.tasks);
    assert.equal(request.agent, join(workspace, agentPath));
    assert.equal(report.manifest.executionTopology, "local-docker-per-trial");
    assert.equal(report.manifest.vcpus, undefined);
    assert.equal(report.results["eve"].provenance.source.revision, agentRef);
    assert.equal(report.results["eve"].trials.length, selection.tasks.length * 2);
    const markdown = await readFile(join(workspace, "results/report.md"), "utf8");
    assert.match(markdown, /Missing required filter/);
    const repository = { full_name: base.agentRepository, fork: false };
    const published = await publishComment({
      report,
      markdown,
      event: { repository, pull_request: { number: 1, head: { sha: agentRef } } },
      api: async (method, path) =>
        method !== "GET"
          ? { id: 1 }
          : path.endsWith("/pulls/1")
            ? {
                number: 1,
                state: "open",
                base: { repo: repository },
                head: { sha: agentRef, repo: repository },
              }
            : [],
    });
    assert.equal(published.status, "created");
  }
});

test("selection and result coverage drive completeness without a dataset-specific case list", () => {
  const candidate = result(shaA, 0);
  const manifest = {
    ...buildManifest(validateConfig(base), [candidate]),
    tasks: ["fix-git", "another-task"],
  };
  assert.equal(buildReport(manifest, assessHarness(manifest, candidate)).status, "incomplete");
  assert.match(
    buildReport(manifest, assessHarness(manifest, candidate)).issues.join(" "),
    /missing measurement another-task#1/u,
  );
  manifest.tasks = ["fix-git"];
  assert.equal(buildReport(manifest, assessHarness(manifest, candidate)).status, "measured");
  candidate.trials.push({ ...candidate.trials[0] });
  assert.match(
    buildReport(manifest, assessHarness(manifest, candidate)).issues.join(" "),
    /duplicate/u,
  );
  candidate.trials.pop();
  // An agent timeout with a verifier reward is a measured outcome, as the store and comparisons treat it.
  candidate.trials[0].agent.status = "timeout";
  assert.equal(buildReport(manifest, assessHarness(manifest, candidate)).status, "measured");
  for (const status of ["failed", "skipped"]) {
    candidate.trials[0].agent.status = status;
    assert.equal(buildReport(manifest, assessHarness(manifest, candidate)).status, "incomplete");
  }
});

test("local checkout and preparation errors retain an incomplete shared report without starting trials", async (t) => {
  const { workspace, agentRef } = await localWorkspace(t);
  for (const input of [{ agentRef: shaA }, { agentRef, prepare: "exit 7" }]) {
    const config = validateConfig({ ...base, execution: "local", ...input });
    const report = await run(config, {
      workspace,
      modelVersion: fixtureModelVersion,
      backend: {
        async start() {
          assert.fail("must not start");
        },
        async cancel() {},
      },
    });
    assert.equal(report.status, "incomplete");
    assert.match(
      report.issues.join(" "),
      input.prepare ? /preparation exited with 7/u : /checkout must match/u,
    );
    assert.equal(
      JSON.parse(await readFile(join(workspace, "results/report.json"), "utf8")).status,
      "incomplete",
    );
  }
});

test("a model the gateway catalog cannot identify fails the run before any trial starts", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-model-version-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const report = await run(validateConfig(base), {
    workspace,
    modelVersion: async (model) => {
      throw new Error(`${model} is not in the AI Gateway model catalog`);
    },
    backend: {
      async start() {
        assert.fail("must not start");
      },
      async result() {
        return undefined;
      },
      async cancel() {},
    },
  });
  assert.equal(report.status, "incomplete");
  assert.match(report.issues.join(" "), /openai\/test is not in the AI Gateway model catalog/u);
});

const at = (now, offsetSeconds) => new Date(now - offsetSeconds * 1000).toISOString();

test("tty frame keeps animating between polls and stops on done()", async () => {
  const chunks = [];
  const stream = {
    isTTY: true,
    columns: 120,
    rows: 40,
    write(text) {
      chunks.push(text);
      return true;
    },
  };
  const renderer = createProgressRenderer({
    stream,
    frameMs: 5,
    config: { harness: "eve", dataset: "swe-lean", attempts: 1 },
  });
  renderer.update({
    state: "running",
    total: 1,
    done: 0,
    trials: [
      { task: "a", attempt: 1, phase: "agent running", phaseStartedAt: new Date().toISOString() },
    ],
  });
  const before = chunks.length;
  // Redraws are 16 ms but identical frames are not rewritten; the spinner steps every 128 ms.
  await new Promise((resolveWait) => setTimeout(resolveWait, 300));
  const during = chunks.length;
  assert.ok(during - before >= 2, `expected new frames without new status, got ${during - before}`);
  const glyphs = new Set(
    chunks
      .join("")
      .replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "")
      .match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu),
  );
  assert.ok(glyphs.size > 1, "spinner advances");
  renderer.done();
  const after = chunks.length;
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.equal(chunks.length, after, "no frames after done()");
});

const runConfig = {
  job: "ci-local-abc",
  harnesses: ["eve"],
  agentRef: "a70f2a11b6dd0df12bf740feab612d6385e8d1b7",
  model: "google/gemini-3.8-flash",
  dataset: "swe-lean",
  attempts: 1,
  execution: "vercel-sandbox",
  team: "vercel-internal-apps",
  vcpus: 8,
  concurrency: 4,
};

test("header groups run, agents, dataset, trials, and runtime on separate lines", () => {
  assert.equal(
    renderHeader(
      { total: 8, template: { snapshotId: "snap_1", reused: true } },
      { ...runConfig, baselines: ["eve"], references: ["opencode", "codex"] },
    ),
    [
      "eve-bench: run #ci-local-abc began",
      "agents: eve@a70f2a1, eve@baseline (store), opencode (store), codex (store) · google/gemini-3.8-flash",
      "dataset: swe-lean",
      "trials: 1 trial per task · 8 tasks · 32 trial runs (8 new, 24 from the store)",
      "runtime: vercel-sandbox/vercel-internal-apps · 8 vcpus · pool 4 · snapshot snap_1 (reused)",
    ].join("\n"),
  );
  const solo = renderHeader(
    { total: 6 },
    { ...runConfig, attempts: 3, task: "fix-git", execution: "local" },
  ).split("\n");
  assert.equal(solo[1], "agents: eve@a70f2a1 · google/gemini-3.8-flash");
  assert.equal(solo[2], "dataset: swe-lean (fix-git)");
  assert.equal(solo[3], "trials: 3 trials per task · 2 tasks · 6 trial runs");
  assert.equal(solo[4], "runtime: local docker · 8 vcpus · pool 4");
  const live = renderHeader(
    { total: 24 },
    {
      ...runConfig,
      harnesses: ["eve", "opencode", "codex"],
      baselines: ["eve"],
      references: ["opencode", "pi"],
    },
  ).split("\n");
  assert.equal(
    live[1],
    "agents: eve@a70f2a1, opencode, codex, eve@baseline (store), pi (store) · google/gemini-3.8-flash",
  );
  assert.equal(
    live[3],
    "trials: 1 trial per task · 8 tasks · 40 trial runs (24 new, 16 from the store)",
  );
  assert.equal(
    live[4],
    "runtime: vercel-sandbox/vercel-internal-apps · 8 vcpus · pool 4 per harness",
  );
  assert.equal(summarize({ state: "running", total: 8, done: 1, failed: 0 }), "status: running");
  assert.equal(
    summarize({ state: "completed", total: 8, done: 8, failed: 3 }),
    "status: completed · 3 failed",
  );
});

test("sections: completed rows keep results, running rows show pool size, phase, age, and the last command", () => {
  const now = Date.parse("2026-01-01T00:10:00Z");
  assert.equal(formatAge(at(now, 250), now), "4m10s");
  assert.deepEqual(
    renderProgress(
      {
        state: "provisioning",
        total: 8,
        done: 0,
        phase: "install docker",
        phaseStartedAt: at(now, 75),
        trials: [],
      },
      now,
    ),
    ["⠋ template install docker 1m15s"],
  );
  const status = {
    state: "running",
    total: 8,
    done: 3,
    failed: 1,
    finished: [
      {
        task: "break-filter-js-from-html",
        attempt: 1,
        reward: null,
        agentStatus: "failed",
        durationMs: 29_000,
        error: "Agent failed (turn.failed): The model provider filtered this response.",
      },
      {
        task: "log-summary-date-ranges",
        attempt: 1,
        reward: 1,
        agentStatus: "completed",
        durationMs: 95_000,
        inputTokens: 409_000,
        outputTokens: 8_000,
      },
      {
        task: "customer-sku-breakdown",
        attempt: 1,
        reward: 0,
        agentStatus: "completed",
        durationMs: 61_000,
        inputTokens: 900,
        outputTokens: 40,
      },
    ],
    trials: [
      {
        task: "git-multibranch",
        attempt: 1,
        phase: "agent running",
        phaseStartedAt: at(now, 316),
        lastOutputAt: at(now, 4),
        line: "$ bash mkdir -p /git/project",
        lines: ["$ bash ls", "$ bash mkdir -p /git/project"],
      },
      {
        task: "stuck",
        attempt: 1,
        phase: "agent running",
        phaseStartedAt: at(now, 600),
        lastOutputAt: at(now, 150),
        line: "$ bash sleep 999",
      },
    ],
  };
  assert.deepEqual(renderProgress(status, now, undefined, 0, 4), [
    "",
    "completed 3/8:",
    "✗ break-filter-js-from-html#1  incomplete  in 29s  Agent failed (turn.failed): The model provider filtered this response.",
    "✓ log-summary-date-ranges#1    resolved  409K↑ 8K↓  in 1m35s",
    "✓ customer-sku-breakdown#1     reward 0  900↑ 40↓  in 1m01s",
    "",
    "running 2/4:",
    "⠋ git-multibranch#1            agent running 5m16s",
    "  $ bash mkdir -p /git/project",
    "⠋ stuck#1                      agent running 10m00s  ⚠ no output for 2m30s",
    "  $ bash sleep 999",
  ]);
});

test("non-tty (CI): append-only events, never a redrawn frame", () => {
  const out = [];
  const start = Date.parse("2026-01-01T00:00:00Z");
  let now = start;
  const at = (seconds) => new Date(start + seconds * 1000).toISOString();
  const renderer = createProgressRenderer({
    tty: false,
    write: (text) => out.push(text),
    now: () => now,
    config: { ...runConfig, harness: "eve,opencode" },
  });
  const poll = (seconds, status) => {
    now = start + seconds * 1000;
    renderer.update(status);
  };
  poll(0, { state: "provisioning", total: 4, done: 0, phase: "install docker", trials: [] });
  poll(1, { state: "provisioning", total: 4, done: 0, phase: "install docker", trials: [] });
  poll(2, { state: "provisioning", total: 4, done: 0, phase: "snapshot", trials: [] });
  assert.deepEqual(
    out,
    ["eve-bench: template install docker\n", "eve-bench: template snapshot\n"],
    "template phases print once each",
  );

  const trial = (task, harness, phase, extra = {}) => ({
    task,
    attempt: 1,
    harness,
    phase,
    phaseStartedAt: at(3),
    lastOutputAt: at(3),
    line: "$ bash make test",
    ...extra,
  });
  const base = {
    state: "running",
    total: 4,
    done: 0,
    multiHarness: true,
    harnesses: ["eve", "opencode"],
    template: { snapshotId: "snap_1", reused: true },
  };
  for (const seconds of [3, 4, 5])
    poll(seconds, {
      ...base,
      trials: [trial("a", "eve", "agent running"), trial("a", "opencode", "agent running")],
    });
  poll(10, {
    ...base,
    trials: [trial("a", "eve", "verifying"), trial("a", "opencode", "agent running")],
  });
  poll(20, {
    ...base,
    done: 1,
    finished: [
      {
        task: "a",
        attempt: 1,
        harness: "eve",
        reward: 1,
        agentStatus: "completed",
        durationMs: 65_000,
        inputTokens: 185_000,
        outputTokens: 8_000,
      },
    ],
    trials: [trial("a", "opencode", "agent running")],
  });
  // Quiet for over two minutes: one warning, not one per poll.
  poll(130, {
    ...base,
    done: 1,
    finished: [
      {
        task: "a",
        attempt: 1,
        harness: "eve",
        reward: 1,
        agentStatus: "completed",
        durationMs: 65_000,
      },
    ],
    trials: [trial("a", "opencode", "agent running")],
  });
  poll(131, {
    ...base,
    done: 1,
    finished: [
      {
        task: "a",
        attempt: 1,
        harness: "eve",
        reward: 1,
        agentStatus: "completed",
        durationMs: 65_000,
      },
    ],
    trials: [trial("a", "opencode", "agent running")],
  });
  poll(200, {
    ...base,
    state: "completed",
    done: 4,
    trials: [],
    finished: [
      {
        task: "a",
        attempt: 1,
        harness: "eve",
        reward: 1,
        agentStatus: "completed",
        durationMs: 65_000,
      },
      {
        task: "a",
        attempt: 1,
        harness: "opencode",
        reward: null,
        agentStatus: "failed",
        durationMs: 190_000,
        error: "Agent failed (turn.failed): The model provider filtered this response.",
      },
    ],
  });
  poll(201, { ...base, state: "completed", done: 4, trials: [], finished: [] });

  const text = out.join("");
  assert.doesNotMatch(text, /\u001b\[/u, "no ANSI escapes");
  assert.doesNotMatch(text, /\$ bash/u, "no rolling command lines");
  assert.doesNotMatch(text, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u, "no spinner");
  const lines = text.split("\n").filter(Boolean);
  assert.equal(
    lines.filter((line) => line.startsWith("eve-bench: run #")).length,
    1,
    "header once",
  );
  assert.deepEqual(
    lines.filter((line) => /^  (eve|opencode)\//u.test(line)),
    ["  eve/a#1  agent running", "  opencode/a#1  agent running", "  eve/a#1  verifying"],
    "one line per phase change",
  );
  assert.deepEqual(
    lines.filter((line) => /^[✓✗] /u.test(line)),
    [
      "✓ eve/a#1  resolved  185K↑ 8K↓  in 1m05s",
      "✗ opencode/a#1  incomplete  in 3m10s  Agent failed (turn.failed): The model provider filtered this response.",
    ],
    "each result once",
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("⚠ ")),
    ["⚠ opencode/a#1  no output for 2m07s (agent running)"],
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith("status: ")),
    [
      "status: running · 1/4 done · 1 running · 2m10s elapsed",
      "status: completed · 4/4 done · 0 running · 3m20s elapsed",
    ],
    "a heartbeat per minute and one final status",
  );
});

test("non-tty (CI): failures keep their full reason and the status names the failure count once", () => {
  const out = [];
  const renderer = createProgressRenderer({
    tty: false,
    write: (text) => out.push(text),
    now: () => Date.parse("2026-01-01T00:10:00Z"),
    config: runConfig,
  });
  const error =
    "starting benchmark worker: Sandbox benchmark worker exited 1: eve requires resolved node_modules/eve after the workspace install. Use an agent revision with a CI-resolvable dependency graph.";
  renderer.update({
    state: "failed",
    total: 1,
    done: 1,
    failed: 1,
    trials: [],
    template: { snapshotId: "snap_1" },
    finished: [
      { task: "a", attempt: 1, reward: null, agentStatus: "failed", durationMs: 7_000, error },
    ],
  });
  const lines = out.join("").split("\n");
  assert.ok(
    lines.includes(`✗ a#1  incomplete  in 7s  ${error}`),
    "the whole error, not a clipped prefix",
  );
  const status = lines.filter((line) => line.startsWith("status: "));
  assert.equal(status.length, 1);
  assert.equal(status[0].match(/failed/gu)?.length, 2, "state plus a single failure count");
  assert.match(status[0], /^status: failed · 1 failed · 1\/1 done/u);
});

test("finished runs name each failed trial and why they exit 1", () => {
  const report = {
    status: "incomplete",
    issues: ["eve measurement a#1 is incomplete: eve requires resolved node_modules/eve"],
    investigate: { command: "eve-bench trials logs https://github.com/o/r/actions/runs/1" },
    diagnostics: [
      {
        harness: "eve",
        task: "a",
        attempt: 1,
        status: "incomplete",
        error: "eve requires resolved node_modules/eve",
        note: null,
      },
      {
        harness: "pi",
        task: "b",
        attempt: 1,
        status: "reward 0",
        error: null,
        note: "logs were not archived",
      },
    ],
  };
  assert.deepEqual(failureDigest(report), [
    "✗ eve/a#1 (incomplete): eve requires resolved node_modules/eve",
    "    eve-bench trials logs https://github.com/o/r/actions/runs/1 --harness eve --task a",
    "✗ pi/b#1 (reward 0)",
    "    logs were not archived",
    "    eve-bench trials logs https://github.com/o/r/actions/runs/1 --harness pi --task b",
  ]);
  assert.equal(
    exitReason(report),
    "eve-bench: exiting 1 because the run is incomplete\n  - eve measurement a#1 is incomplete: eve requires resolved node_modules/eve",
  );
  assert.equal(exitReason({ ...report, status: "complete" }), null);
});

test("tty: header to scrollback once, one colored live frame", () => {
  const chunks = [];
  const stream = {
    isTTY: true,
    columns: 120,
    rows: 40,
    write(text) {
      chunks.push(text);
      return true;
    },
  };
  const renderer = createProgressRenderer({ stream, config: runConfig });
  renderer.update({
    state: "running",
    total: 2,
    done: 0,
    trials: [
      { task: "a", attempt: 1, phase: "p" },
      { task: "b", attempt: 1, phase: "p" },
    ],
  });
  renderer.update({
    state: "running",
    total: 2,
    done: 1,
    finished: [{ task: "a", attempt: 1, reward: 1, agentStatus: "completed", durationMs: 1000 }],
    trials: [{ task: "b", attempt: 1, phase: "p", line: "x" }],
  });
  renderer.done();
  const text = chunks.join("");
  const visible = text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
  assert.equal(
    (visible.match(/eve-bench: run #ci-local-abc began/gu) ?? []).length,
    1,
    "header once",
  );
  assert.ok(visible.includes("completed 1/2:\n✓ a#1  resolved  in 1s"), visible);
  assert.ok(visible.includes("running 1/4:"));
  assert.match(text, /\u001b\[32m/u, "colors on tty");
  assert.match(text, /\u001b\[\d*[AJK]/u, "frame is redrawn, not appended");
});

test("baseline compatibility and isMeasured agree on every agent outcome", async () => {
  const { isMeasured } = await import("../src/core/measurement.ts");
  const candidate = result(shaA, 0);
  for (const status of ["completed", "timeout", "failed", "skipped"]) {
    for (const usage of [
      undefined,
      { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      { inputTokens: 7, outputTokens: 1, cachedTokens: 0 },
    ]) {
      for (const reachedModel of [undefined, true]) {
        for (const reward of [0, 1, null]) {
          const baseline = result("c".repeat(40), 0);
          const trial = baseline.trials[0];
          Object.assign(trial, {
            reward,
            agent: { status, exitCode: status === "failed" ? 1 : 0, durationMs: 5 },
          });
          if (usage) trial.usage = usage;
          else delete trial.usage;
          if (reachedModel) trial.reachedModel = true;
          const label = JSON.stringify({ status, usage, reachedModel, reward });
          assert.equal(
            checkCompatibility(baseline, candidate).compatible,
            isMeasured(trial),
            label,
          );
        }
      }
    }
  }
});
