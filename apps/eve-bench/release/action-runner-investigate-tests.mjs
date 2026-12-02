import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harnessProvenance } from "./test-fixtures.mjs";

import { createApp, defineApp } from "capable-kit";

import { createTrialsLogsCapability, RunnerErrors } from "../src/app.ts";
import { RunDownloadError } from "../src/core/run-reference.ts";
import {
  assessHarness,
  buildManifest,
  buildReport,
  investigateHint,
  reportMarkdown,
  validateConfig,
} from "./action-runner.mjs";

const sha = "a".repeat(40);
const config = validateConfig({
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
});
const trial = (task, reward, attempt = 1) => ({
  task,
  attempt,
  harness: "eve",
  model: "openai/test",
  reward,
  agent: { status: "completed", exitCode: 0, durationMs: 5 },
  verifier: { status: "completed", exitCode: 0, durationMs: 1 },
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
});
const result = {
  job: "j",
  dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
  harness: "eve",
  model: "openai/test",
  trials: [trial("fix-git", 0), trial("regex-log", 1), trial("regex-log", 0, 2)],
  summary: { tasks: 2, attempts: 3, resolved: 1, meanReward: 0.3 },
  provenance: {
    runner: { repository: "example/bench", revision: sha },
    source: { repository: "example/agents", revision: sha, path: "agent" },
    run: {
      repository: "example/agents",
      id: "123",
      attempt: 1,
      url: "https://github.com/example/agents/actions/runs/123",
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
    verifiers: { "fix-git": "sha256:f", "regex-log": "sha256:r" },
  },
};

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

test("each diagnostic carries a full trials logs command: the CI run URL in Actions, the output directory locally", async () => {
  const manifest = buildManifest(config, [result]);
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
  const base = { ...buildReport(manifest, assessHarness(manifest, result)), diagnostics };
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
      JSON.stringify(result),
    );
    await mkdir(join(destination, "swe-lean-eve", "trials", "eve", "fix-git", "1"), {
      recursive: true,
    });
    await writeFile(
      join(destination, "swe-lean-eve", "trials", "eve", "fix-git", "1", "agent.log"),
      "from ci\n",
    );
  };
  const app = createApp(
    defineApp({
      name: "t",
      version: "0",
      description: "t",
      capabilities: { trials: { logs: createTrialsLogsCapability(download) } },
    }),
  );
  const url = "https://github.com/vercel/eve/actions/runs/123";
  const listing = await app.trials.logs({ run: url });
  assert.deepEqual(
    listing.trials.map((entry) => [entry.harness, entry.task, entry.attempt, entry.status]),
    [
      ["eve", "fix-git", 1, "unresolved"],
      ["eve", "regex-log", 1, "resolved"],
      ["eve", "regex-log", 2, "unresolved"],
    ],
  );
  const logs = await app.trials.logs({ run: `${url}/attempts/2`, task: "fix-git" });
  assert.deepEqual(logs.agentTail, ["from ci"]);
  assert.equal(logs.trial.directory, "swe-lean-eve/trials/eve/fix-git/1");
  assert.deepEqual(downloads, [[url, undefined]], "the second call is served from the cache");
  await app.trials.logs({ run: url, artifact: "swe-lean-eve" });
  assert.deepEqual(downloads[1], [url, "swe-lean-eve"]);
  await assert.rejects(
    app.trials.logs({ run: "https://github.com/vercel/eve/actions/runs/404" }),
    (error) =>
      RunnerErrors.RUN_UNAVAILABLE.is(error) &&
      /Run 404 has no benchmark artifact/u.test(error.data?.reason ?? ""),
  );
});
