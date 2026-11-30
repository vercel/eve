import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  downloadRunArtifacts,
  parseRunUrl,
  resolveRunDirectory,
  runCacheDir,
  RunDownloadError,
  type RunReference,
} from "./run-reference.ts";
import { listTrials, readTrialLogs, runHarnesses } from "./trial-logs.ts";

test("run URLs are recognised strictly; attempt and job suffixes are ignored", () => {
  const expected: RunReference = {
    owner: "vercel",
    repo: "eve",
    id: "123",
    url: "https://github.com/vercel/eve/actions/runs/123",
  };
  assert.deepEqual(parseRunUrl("https://github.com/vercel/eve/actions/runs/123"), expected);
  assert.deepEqual(parseRunUrl("https://github.com/vercel/eve/actions/runs/123/"), expected);
  assert.deepEqual(
    parseRunUrl("https://github.com/vercel/eve/actions/runs/123/attempts/2"),
    expected,
  );
  assert.deepEqual(parseRunUrl("https://github.com/vercel/eve/actions/runs/123/job/456"), expected);
  assert.deepEqual(
    parseRunUrl(" https://github.com/vercel-labs/eve.bench/actions/runs/9 ")?.repo,
    "eve.bench",
  );
  for (const value of [
    "results",
    "/tmp/results",
    "http://github.com/vercel/eve/actions/runs/123",
    "https://github.com/vercel/eve/actions/runs/abc",
    "https://github.com/vercel/eve/actions/runs/123/other",
    "https://github.com/vercel/eve/actions/runs/123?x=1",
    "https://github.com/vercel/actions/runs/123",
    "https://github.com/-bad/eve/actions/runs/1",
    "https://github.com/vercel/eve/actions/runs/123 --harness x",
    "https://evil.com/vercel/eve/actions/runs/123",
  ])
    assert.equal(parseRunUrl(value), null, value);
});

test("cache directory honours XDG_CACHE_HOME and the artifact filter", () => {
  const reference = parseRunUrl("https://github.com/vercel/eve/actions/runs/123")!;
  assert.equal(
    runCacheDir(reference, { XDG_CACHE_HOME: "/x" }),
    "/x/eve-bench/runs/vercel~eve~123",
  );
  assert.equal(
    runCacheDir({ ...reference, artifact: "swe-lean-eve" }, { XDG_CACHE_HOME: "/x" }),
    "/x/eve-bench/runs/vercel~eve~123~swe-lean-eve",
  );
  assert.match(runCacheDir(reference, {}), /\/\.cache\/eve-bench\/runs\/vercel~eve~123$/u);
});

test("a run URL downloads once into the cache and is reused afterwards; failures leave no cache", async (t) => {
  const cache = await mkdtemp(join(tmpdir(), "eve-run-cache-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: cache };
  const calls: string[][] = [];
  const download = async (reference: RunReference, destination: string, artifact?: string) => {
    calls.push([reference.id, artifact ?? ""]);
    await mkdir(join(destination, "jobs", "eve"), { recursive: true });
    await writeFile(
      join(destination, "jobs", "eve", "result.json"),
      JSON.stringify({
        job: "j",
        harness: "eve",
        model: "m",
        dataset: { name: "d", version: "1", commit: "c" },
        trials: [],
        summary: { tasks: 0, attempts: 0, resolved: 0, meanReward: 0 },
      }),
    );
  };
  const url = "https://github.com/vercel/eve/actions/runs/123";
  const first = await resolveRunDirectory(url, { download, env });
  assert.equal(first.cached, false);
  assert.equal(first.directory, join(cache, "eve-bench/runs/vercel~eve~123"));
  await access(join(first.directory, ".complete"));
  const second = await resolveRunDirectory(url, { download, env });
  assert.equal(second.cached, true);
  assert.deepEqual(calls, [["123", ""]], "the second call reads the cache");
  await resolveRunDirectory(url, { download, env, artifact: "swe-lean-eve" });
  assert.deepEqual(
    calls[1],
    ["123", "swe-lean-eve"],
    "an artifact filter is a distinct cache entry and reaches gh as -n",
  );
  assert.equal((await resolveRunDirectory("/some/local/dir", { download, env })).reference, null);
  await assert.rejects(
    resolveRunDirectory("/some/local/dir", { download, env, artifact: "x" }),
    /--artifact only applies/u,
  );

  const empty = async () => {};
  await assert.rejects(
    resolveRunDirectory("https://github.com/vercel/eve/actions/runs/7", { download: empty, env }),
    /Run 7 has no benchmark artifact \(it may still be running, or artifacts expired\)\./u,
  );
  await assert.rejects(access(join(cache, "eve-bench/runs/vercel~eve~7")), { code: "ENOENT" });
  const failing = async () => {
    throw new RunDownloadError("boom");
  };
  await assert.rejects(
    resolveRunDirectory("https://github.com/vercel/eve/actions/runs/8", { download: failing, env }),
    /boom/u,
  );
  await assert.rejects(access(join(cache, "eve-bench/runs/vercel~eve~8")), { code: "ENOENT" });
});

test("a missing gh binary produces the install/auth message", async (t) => {
  const previous = process.env.PATH;
  process.env.PATH = await mkdtemp(join(tmpdir(), "eve-empty-path-"));
  t.after(() => {
    process.env.PATH = previous;
  });
  const scratch = await mkdtemp(join(tmpdir(), "eve-run-dl-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await assert.rejects(
    downloadRunArtifacts(
      {
        owner: "vercel",
        repo: "eve",
        id: "1",
        url: "https://github.com/vercel/eve/actions/runs/1",
      },
      scratch,
    ),
    (error: unknown) =>
      error instanceof RunDownloadError &&
      error.message ===
        "Install the GitHub CLI and run `gh auth login` with read access to vercel/eve; logs come from the run's workflow artifact.",
  );
});

test("downloaded runs may hold one artifact directly or several artifact directories", async (t) => {
  const run = await mkdtemp(join(tmpdir(), "eve-run-artifacts-"));
  t.after(() => rm(run, { recursive: true, force: true }));
  const result = (harness: string) =>
    JSON.stringify({
      job: harness,
      harness,
      model: "m",
      dataset: { name: "d", version: "1", commit: "c" },
      trials: [
        {
          task: "fix-git",
          attempt: 1,
          harness,
          model: "m",
          reward: 1,
          agent: { status: "completed", exitCode: 0, durationMs: 1 },
          verifier: { status: "completed", exitCode: 0, durationMs: 1 },
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
        },
      ],
      summary: { tasks: 1, attempts: 1, resolved: 1, meanReward: 1 },
    });
  const layout: readonly (readonly [string, string])[] = [
    ["swe-lean-eve", "eve"],
    ["swe-lean-pi", "pi"],
    ["swe-lean-eve-rerun", "eve"],
  ];
  for (const [artifact, harness] of layout) {
    await mkdir(join(run, artifact, "jobs", harness), { recursive: true });
    await writeFile(join(run, artifact, "jobs", harness, "result.json"), result(harness));
    await mkdir(join(run, artifact, "trials", harness, "fix-git", "1"), { recursive: true });
    await writeFile(
      join(run, artifact, "trials", harness, "fix-git", "1", "agent.log"),
      `${artifact}\n`,
    );
  }
  await writeFile(join(run, ".complete"), "x");
  const harnesses = await runHarnesses(run);
  assert.deepEqual(harnesses.map((entry) => entry.harness).sort(), [
    "pi",
    "swe-lean-eve-rerun/eve",
    "swe-lean-eve/eve",
  ]);
  assert.deepEqual((await listTrials(run)).map((trial) => trial.harness).sort(), [
    "pi",
    "swe-lean-eve-rerun/eve",
    "swe-lean-eve/eve",
  ]);
  const picked = await readTrialLogs(run, "fix-git", 1, 10, "swe-lean-eve-rerun/eve");
  assert.deepEqual(picked?.agentTail, ["swe-lean-eve-rerun"]);
  assert.equal(picked?.trial.directory, "swe-lean-eve-rerun/trials/eve/fix-git/1");
  const single = await mkdtemp(join(tmpdir(), "eve-run-single-"));
  t.after(() => rm(single, { recursive: true, force: true }));
  await mkdir(join(single, "jobs", "pi"), { recursive: true });
  await writeFile(join(single, "jobs", "pi", "result.json"), result("pi"));
  assert.deepEqual(
    (await runHarnesses(single)).map((entry) => entry.harness),
    ["pi"],
  );
  assert.equal(await readFile(join(run, ".complete"), "utf8"), "x");
});
