import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createApp } from "capable-kit";

import { app, createDefinition, jobResultSchema, RunnerErrors } from "./app.ts";
import type { JobResult } from "./core/result.ts";
import type { JobBackend, StartJobRequest } from "./execution/backend.ts";

const baseResult: JobResult = {
  job: "base",
  dataset: { name: "fixture", version: "1", commit: "abc" },
  harness: "oracle",
  model: "none",
  trials: [trial("one", 0), trial("two", 1)],
  summary: { tasks: 2, attempts: 2, resolved: 1, meanReward: 0.5 },
};

const candidateResult: JobResult = {
  ...baseResult,
  job: "candidate",
  trials: [trial("one", 1), trial("two", 1)],
  summary: { tasks: 2, attempts: 2, resolved: 2, meanReward: 1 },
};

test("read capabilities expose checked-in datasets, tasks, and harnesses", async () => {
  const datasets = await app.datasets.list({});
  const terminalBench = datasets.find((dataset) => dataset.name === "terminal-bench");
  assert.ok(terminalBench && terminalBench.taskCount > 0);

  const listedTasks = await app.tasks.list({ dataset: terminalBench.name });
  assert.equal(listedTasks.dataset, terminalBench.name);
  assert.ok(listedTasks.tasks.length > 0);

  const tasks = await app.tasks.list({ cohort: "smoke" });
  assert.equal(tasks.dataset, "terminal-bench");
  assert.deepEqual(
    tasks.tasks.map((task) => task.name),
    [
      "fix-git",
      "openssl-selfsigned-cert",
      "regex-log",
      "sqlite-db-truncate",
      "log-summary-date-ranges",
    ],
  );

  const harnesses = await app.harnesses.list({});
  assert.deepEqual(
    harnesses.map((harness) => harness.name),
    ["eve", "oracle", "codex", "claude-code", "opencode", "pi", "hermes", "fx"],
  );
  assert.ok(harnesses.every((harness) => Array.isArray(harness.credentials)));
});

test("job result schemas preserve bounded per-session samples", () => {
  const sessionMetrics = [{ toolCallsPerTurn: [0, 4, 2] }];
  const input = { ...baseResult, trials: [{ ...baseResult.trials[0], sessionMetrics }] };
  assert.deepEqual(jobResultSchema.parse(input).trials[0]?.sessionMetrics, sessionMetrics);
  assert.throws(() =>
    jobResultSchema.parse({
      ...input,
      trials: [{ ...input.trials[0], sessionMetrics: [{ toolCallsPerTurn: [-1] }] }],
    }),
  );
});

test("jobs.diff accepts in-process JobResult fixtures", async () => {
  assert.deepEqual(await app.jobs.diff({ base: baseResult, candidate: candidateResult }), [
    { task: "one", base: 0, candidate: 1, delta: 1 },
    { task: "two", base: 1, candidate: 1, delta: 0 },
  ]);
});

test("jobs.result reads a fixture result under a temporary .generated tree", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, ".generated", "jobs", "fixture");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "result.json"), `${JSON.stringify(baseResult)}\n`);
  assert.deepEqual(await app.jobs.result({ job: dir }), baseResult);
});

test("saved result reads reject invalid, oversized, and non-regular files with sanitized declared errors", async (t) => {
  for (const kind of ["malformed", "schema", "null", "oversized", "directory", "symlink", "fifo"]) {
    await t.test(kind, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "eve-private-result-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const path = join(root, "result.json");
      if (kind === "directory") await mkdir(path);
      else if (kind === "symlink") {
        const target = join(root, "private.json");
        await writeFile(target, JSON.stringify(baseResult));
        await symlink(target, path);
      } else if (kind === "fifo") await promisify(execFile)("mkfifo", [path]);
      else if (kind === "oversized") {
        const file = await open(path, "w");
        try {
          await file.truncate(32 * 1024 * 1024 + 1);
        } finally {
          await file.close();
        }
      } else {
        await writeFile(
          path,
          kind === "malformed"
            ? "PRIVATE_RESULT_CONTENT not JSON"
            : kind === "null"
              ? "null"
              : '{"private":"PRIVATE_RESULT_CONTENT"}',
        );
      }
      for (const call of [
        () => app.jobs.result({ job: root }),
        () => app.jobs.compare({ jobs: [baseResult, root], format: "json" }),
        () => app.jobs.diff({ base: root, candidate: candidateResult }),
      ]) {
        await assert.rejects(call(), (error: unknown) => {
          assert.ok(RunnerErrors.INVALID_JOB_RESULT.is(error));
          assert.equal(
            (error as Error).message,
            "Saved job result is invalid or could not be read.",
          );
          const published = JSON.stringify(error) + String(error);
          assert.ok(!published.includes(root));
          assert.doesNotMatch(published, /PRIVATE_RESULT_CONTENT|SyntaxError|ENOENT|ZodError/u);
          return true;
        });
      }
    });
  }
});

test("saved result byte cap is inclusive", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-result-cap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = JSON.stringify(baseResult);
  await writeFile(
    join(root, "result.json"),
    content + " ".repeat(32 * 1024 * 1024 - Buffer.byteLength(content)),
  );
  assert.deepEqual(await app.jobs.result({ job: root }), baseResult);
});

test("unknown dataset and job failures use declared errors", async () => {
  await assert.rejects(app.tasks.list({ dataset: "does-not-exist" }), (error: unknown) =>
    RunnerErrors.UNKNOWN_DATASET.is(error),
  );
  await assert.rejects(app.jobs.result({ job: "does-not-exist" }), (error: unknown) =>
    RunnerErrors.JOB_NOT_FOUND.is(error),
  );
});

test("jobs.start with local task directories runs only those directories", async () => {
  const started: StartJobRequest[] = [];
  const backend: JobBackend = {
    has: async () => false,
    start: async (request) => void started.push(request),
    status: async () => undefined,
    result: async () => undefined,
    cancel: async () => undefined,
  };
  const local = createApp(createDefinition(backend));
  await local.jobs.start({ harness: "oracle", job: "one", taskDir: "test/stress/tasks/happy" });
  await local.jobs.start({
    harness: "oracle",
    job: "two",
    taskDirs: ["test/stress/tasks/happy", "test/stress/tasks/abort-a"],
  });
  assert.deepEqual(
    started.map(({ selection }) => [
      selection.lock.name,
      selection.tasks.length,
      selection.taskDirs.length,
    ]),
    [
      ["local", 0, 1],
      ["local", 0, 2],
    ],
  );
});

test("jobs.start accepts compaction as an object or the JSON string the CLI sends", async () => {
  const started: StartJobRequest[] = [];
  const backend: JobBackend = {
    has: async () => false,
    start: async (request) => void started.push(request),
    status: async () => undefined,
    result: async () => undefined,
    cancel: async () => undefined,
  };
  const local = createApp(createDefinition(backend));
  const compaction = { strategy: "native", contextWindowTokens: 64_000, threshold: 0.5 } as const;
  await local.jobs.start({
    harness: "oracle",
    job: "object",
    taskDir: "test/stress/tasks/happy",
    compaction,
  });
  await local.jobs.start({
    harness: "oracle",
    job: "string",
    taskDir: "test/stress/tasks/happy",
    compaction: JSON.stringify(compaction),
  });
  assert.deepEqual(
    started.map((request) => request.compaction),
    [compaction, compaction],
  );
  for (const bad of ['{"strategy":"bogus"}', "not json"]) {
    await assert.rejects(
      local.jobs.start({
        harness: "oracle",
        job: "bad",
        taskDir: "test/stress/tasks/happy",
        compaction: bad,
      }),
      /Compaction must be an object/u,
    );
  }
  await assert.rejects(
    local.jobs.start({
      harness: "oracle",
      job: "bad",
      taskDir: "test/stress/tasks/happy",
      compaction: { strategy: "bogus" } as never,
    }),
  );
  assert.equal(started.length, 2);
});

function trial(task: string, reward: number) {
  return {
    task,
    attempt: 1,
    harness: "oracle",
    model: "none",
    reward,
    agent: { status: "completed" as const, exitCode: 0, durationMs: 1 },
    verifier: { status: "completed" as const, exitCode: 0, durationMs: 1 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  };
}
