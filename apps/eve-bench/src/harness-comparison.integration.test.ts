import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { createApp } from "capable-kit";
import { app, createDefinition, RunnerErrors } from "./app.ts";
import type { JobResult } from "./core/result.ts";
import type { JobBackend, StartJobRequest } from "./execution/backend.ts";
import { LocalJobBackend } from "./execution/local.ts";

const model = "test/model";

const exec = promisify(execFile);

function result(harness: string): JobResult {
  return {
    job: harness,
    dataset: { name: "swe-lean", version: "v2", commit: "dataset-fixture" },
    harness,
    model,
    trials: [
      {
        task: "task-a",
        attempt: 1,
        harness,
        model,
        reward: 1,
        agent: { status: "completed", exitCode: 0, durationMs: 100 },
        verifier: { status: "completed", exitCode: 0, durationMs: 20 },
        sessionMetrics: [{ toolCallsPerTurn: [0, 2] }],
        usage: { inputTokens: 50, outputTokens: 10, cachedTokens: 0, costUsd: 0.001 },
        startedAt: "2026-09-19T00:00:00Z",
        finishedAt: "2026-09-19T00:00:01Z",
      },
    ],
    summary: { tasks: 1, attempts: 1, resolved: 1, meanReward: 1 },
    provenance: {
      execution: {
        attempts: 1,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      harness: { version: harness },
      verifiers: { "task-a": "sha256:fixture" },
      runner: { repository: "example/runner", revision: "a".repeat(40) },
      source: { repository: "example/agent", revision: "b".repeat(40), path: "agent" },
      run: {
        repository: "example/agent",
        id: harness,
        attempt: 1,
        url: `https://github.com/example/agent/actions/runs/${harness}`,
      },
    },
  };
}

test("the comparison capability reads saved jobs and never executes agents", async (t) => {
  const start = t.mock.method(LocalJobBackend.prototype, "start", async () => {
    assert.fail("saved comparisons must not execute agents");
  });
  const root = await mkdtemp(join(tmpdir(), "eve-harness-comparison-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const results = ["eve", "codex", "opencode"].map(result).map((value) =>
    value.harness === "opencode"
      ? {
          ...value,
          trials: value.trials.map((trial) => ({
            ...trial,
            reward: 0,
            feedback: "Failed check: expected_sources",
          })),
        }
      : value,
  );
  const jobs = await Promise.all(
    results.map(async (value) => {
      const dir = join(root, value.harness);
      await mkdir(dir);
      await writeFile(join(dir, "result.json"), JSON.stringify(value));
      return dir;
    }),
  );
  const data = JSON.parse(await app.jobs.compare({ jobs, format: "json" }));
  assert.equal(data.compatible, true);
  assert.deepEqual(data.results, results);
  assert.equal(data.summary.baseline, "eve");
  const { stdout } = await exec(process.execPath, [
    "src/surfaces/cli.ts",
    "jobs",
    "compare",
    "--jobs",
    JSON.stringify(jobs),
    "--format",
    "markdown",
  ]);
  for (const title of [
    "Resolved",
    "Cost (USD)",
    "Input tokens",
    "Output tokens",
    "Latency (median)",
  ])
    assert.ok(stdout.includes(`## ${title}\n`), title);
  assert.match(stdout, /\| task-a \|/u);
  assert.match(stdout, /\| vs eve \| baseline \|/u);
  for (const harness of ["eve", "codex", "opencode"])
    assert.match(stdout, new RegExp(`<summary>${harness}: `));
  // Saved feedback survives loading and explains the unresolved attempt.
  assert.ok(
    stdout.includes(
      "| task-a | 1 | no | $0.001 | 50 | 10 | 0.1s | Failed check: expected\\_sources |",
    ),
  );
  assert.doesNotMatch(stdout, /Bundle:/u);
  assert.equal(stdout.trim(), (await app.jobs.compare({ jobs, format: "markdown" })).trim());
  const cliJson = await exec(process.execPath, [
    "src/surfaces/cli.ts",
    "jobs",
    "compare",
    "--jobs",
    JSON.stringify(jobs),
    "--format",
    "json",
  ]);
  assert.deepEqual(JSON.parse(cliJson.stdout), data);
  assert.equal(start.mock.callCount(), 0);
});

test("agent processes that failed before any model call cannot masquerade as a zero-score baseline", async () => {
  const failed = result("codex");
  const data = JSON.parse(
    await app.jobs.compare({
      jobs: [
        result("eve"),
        {
          ...failed,
          trials: failed.trials.map(({ usage: _usage, ...trial }) => ({
            ...trial,
            reward: 0,
            agent: { ...trial.agent, status: "failed" as const, exitCode: 1 },
          })),
        },
      ],
      format: "json",
    }),
  );
  assert.equal(data.complete, false);
  assert.ok(
    data.issues.some((issue: string) => issue.includes("agent failed before any model call")),
  );
});

test("agent processes that failed after a model call are compared as measured losses", async () => {
  const failed = result("codex");
  const data = JSON.parse(
    await app.jobs.compare({
      jobs: [
        result("eve"),
        {
          ...failed,
          trials: failed.trials.map((trial) => ({
            ...trial,
            reward: 0,
            agent: { ...trial.agent, status: "failed" as const, exitCode: 1 },
          })),
        },
      ],
      format: "json",
    }),
  );
  assert.deepEqual(data.issues, []);
  assert.equal(data.complete, true);
});

test("model-backed jobs require an explicit model, while oracle stays model-free", async () => {
  const requests: StartJobRequest[] = [];
  const backend: JobBackend = {
    has: async () => false,
    start: async (input) => {
      requests.push(input);
    },
    status: async () => undefined,
    result: async () => undefined,
    cancel: async () => undefined,
  };
  const mocked = createApp(createDefinition(backend));
  const harnesses = [
    "eve",
    "eve",
    "codex",
    "claude-code",
    "opencode",
    "pi",
    "hermes",
    "fx",
  ] as const;
  for (const harness of harnesses) {
    for (const model of [undefined, ""]) {
      await assert.rejects(
        mocked.jobs.start({ harness, model, dataset: "swe-lean", job: "missing" }),
        (error: unknown) => RunnerErrors.MISSING_MODEL.is(error),
      );
    }
  }
  await assert.rejects(
    mocked.jobs.start({ dataset: "swe-lean", job: "missing" }),
    (error: unknown) => RunnerErrors.MISSING_MODEL.is(error),
  );
  assert.equal(requests.length, 0);
  await mocked.jobs.start({ harness: "oracle", dataset: "swe-lean", job: "oracle" });
  for (const harness of [...harnesses, "oracle"] as const) {
    await mocked.jobs.start({
      harness,
      dataset: "swe-lean",
      job: `explicit-${harness}`,
      model: "other/model",
    });
  }
  assert.deepEqual(
    requests.map((request) => request.model),
    ["none", ...[...harnesses, "oracle"].map(() => "other/model")],
  );
});

test("the CLI rejects missing models before task selection and allows oracle or explicit models", async () => {
  const command = ["src/surfaces/cli.ts", "jobs", "start"];
  for (const harness of ["codex", "oracle"]) {
    for (const modelArgs of [[], ["--model", "other/model"]]) {
      await assert.rejects(
        exec(process.execPath, [
          ...command,
          "--harness",
          harness,
          "--dataset",
          "does-not-exist",
          ...modelArgs,
        ]),
        (error: unknown) => {
          const failure = error as { code: number; stderr: string; stdout: string };
          assert.equal(failure.code, 1);
          const output = failure.stderr + failure.stdout;
          if (harness === "codex" && modelArgs.length === 0) {
            assert.match(output, /model is required/u);
          } else {
            assert.doesNotMatch(output, /model is required/u);
            assert.match(output, /[Uu]nknown dataset/u);
          }
          return true;
        },
      );
    }
  }
});
