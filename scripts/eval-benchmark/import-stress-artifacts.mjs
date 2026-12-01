// Each merged release PR's final head contributes at most one hosted mock leg, keyed
// by its original GitHub run/attempt and dated at measurement time. Its measured
// tree must match the merge commit. Only successful e2e jobs uploaded archives;
// imported reliability metrics are therefore not comparable with benchmark runs.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { METRICS_VERSION } from "../eval-metrics/standard.mjs";
import { isMainModule } from "../lib/cli.mjs";
import {
  github,
  githubPages,
  githubToken,
  jsonl,
  MIRROR_PREFIX,
  reportItem,
  stressOptions,
  openArchive,
  tempDirectory,
} from "./artifacts.mjs";
import { fixtureDigest, gitObjectId } from "./digest.mjs";
import { publishRun, vercelBlobStore } from "./publish.mjs";
import { LEG_ARTIFACT_PREFIX, buildRecords, readLegs } from "./records.mjs";

const ROOT = `imports/metrics-v${METRICS_VERSION}/runs`;
const FIXTURE = "agent-workflow-stress";
const FIXTURE_DIR = `e2e/fixtures/${FIXTURE}`;

export function selectReleaseBuilds(mirrored, mergedByHead) {
  const byPull = new Map();
  for (const metadata of mirrored) {
    const { head_sha, attempt } = metadata.workflow_run;
    const pull = mergedByHead.get(head_sha);
    if (pull === undefined || !Number.isInteger(attempt)) continue;
    const chosen = byPull.get(pull.number);
    if (!chosen || attempt > chosen.metadata.workflow_run.attempt)
      byPull.set(pull.number, { metadata, pull });
  }
  return [...byPull.values()].sort((a, b) =>
    a.metadata.artifact.created_at.localeCompare(b.metadata.artifact.created_at),
  );
}

/** The fixture's eval ids at a commit, as `eve eval --list` names them. */
function evalIdsAt(sha) {
  const evalsDir = `${FIXTURE_DIR}/evals/`;
  return execFileSync("git", ["ls-tree", "-r", "--name-only", sha, evalsDir], { encoding: "utf8" })
    .split("\n")
    .filter((path) => path.endsWith(".eval.ts"))
    .map((path) => path.slice(evalsDir.length, -".eval.ts".length))
    .sort();
}

// Deleted PR merge refs cannot be fetched with git; GitHub's API still knows their trees.
async function measurementMismatch({ measuredSha, sha, repo, token }) {
  if (!measuredSha) return "the archive does not name the commit it measured";
  const path = `/repos/${repo}/git/commits/${measuredSha}`;
  const response = await github(`https://api.github.com${path}`, token, {
    label: path,
    optional: true,
  });
  if (response === null) return `the measured commit ${measuredSha} no longer exists`;
  const measured = await response.json();
  const releaseTree = gitObjectId(`${sha}^{tree}`);
  if (measured.tree.sha !== releaseTree)
    return `the measured commit ${measuredSha} and the release merge commit ${sha} have different trees`;
  return undefined;
}

/** Lays out one archive as the benchmark's downloaded leg directory. */
function stageLeg({ archive, legsDir, leg, sha, evalIds }) {
  using extracted = tempDirectory("eve-stress-import-");
  const files = join(extracted.path, "files");
  const unzip = openArchive(extracted.path, archive);
  unzip("-q", "-d", files);
  const evalsDir = join(files, FIXTURE_DIR, ".eve", "evals");
  const runs = readdirSync(evalsDir);
  if (runs.length !== 1)
    throw new Error(`Expected one .eve/evals run in the archive, found ${runs.length}.`);
  const dir = join(legsDir, `${LEG_ARTIFACT_PREFIX}${leg.leg_id}`);
  mkdirSync(dir, { recursive: true });
  cpSync(join(evalsDir, runs[0]), join(dir, "run"), { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ leg_id: leg.leg_id, sha, runner_os: "Linux" }),
  );
  writeFileSync(join(dir, "expected.json"), JSON.stringify(evalIds.map((id) => ({ id }))));
}

/** The plan the benchmark would have written for this one hosted mock leg. */
function planFor({ metadata, sha, evalIds }) {
  const leg = {
    leg_id: `mock__${FIXTURE}__mock__vercel__1`,
    kind: "mock",
    fixture: FIXTURE,
    dir: FIXTURE_DIR,
    model_name: "mock",
    model_id: "mock",
    world: "vercel",
    world_package: "",
    hosted: true,
    attempt: 1,
  };
  return {
    schema_version: 1,
    sha,
    planned_at: metadata.report_generated_at ?? metadata.artifact.created_at,
    registry: {
      attempts: 1,
      mock_attempts: 1,
      // e2e-vercel ran one leg, at the fixture's own maxConcurrency of 1.
      concurrency: { legs: 1, evals_per_leg: 1 },
      models: [],
      mock_worlds: ["vercel"],
      mock_fixtures: [FIXTURE],
      fixtures: [
        {
          name: FIXTURE,
          dir: FIXTURE_DIR,
          digest: fixtureDigest(sha, FIXTURE_DIR),
          eval_ids: evalIds,
        },
      ],
    },
    legs: [leg],
  };
}

// A run's pull_requests can name a newer PR on this reused branch. Match by final head instead.
async function mergedReleasePulls({ repo, branch, token }) {
  const path = `/repos/${repo}/pulls?state=closed&head=${repo.split("/")[0]}:${branch}`;
  const pulls = await githubPages(path, token, 20, `${branch} pull requests`);
  return new Map(pulls.filter((pull) => pull.merged_at).map((pull) => [pull.head.sha, pull]));
}

if (isMainModule(import.meta.url)) {
  const { dryRun, repo, branch } = stressOptions();
  const blobToken = process.env.EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN;
  if (!blobToken)
    throw new Error(
      "EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN is required to read the mirrored archives.",
    );
  const store = await vercelBlobStore(blobToken);
  const token = githubToken();

  const metadataPaths = (await store.list(`${MIRROR_PREFIX}/`)).filter((path) =>
    path.endsWith("/metadata.json"),
  );
  const mirrored = await Promise.all(
    metadataPaths.map(async (path) => ({ ...JSON.parse(await store.read(path)), path })),
  );
  const builds = selectReleaseBuilds(mirrored, await mergedReleasePulls({ repo, branch, token }));
  console.error(
    `${mirrored.length} mirrored archives; ${builds.length} are release builds of a merged PR's final head.`,
  );

  const counts = { imported: 0, skipped: 0, rejected: 0, failed: 0 };
  for (const { metadata, pull } of builds) {
    const { id: runId, attempt } = metadata.workflow_run;
    const label = `eve ${metadata.eve_version} (PR #${pull.number}, run ${runId}/${attempt})`;
    using temp = tempDirectory("eve-stress-legs-");
    await reportItem(counts, label, async () => {
      if ((await store.read(`${ROOT}/${runId}/${attempt}/manifest.json`)) !== null)
        return ["skipped", "already imported"];
      const sha = pull.merge_commit_sha;
      const mismatch = await measurementMismatch({
        measuredSha: metadata.workflow_run.merge_sha,
        sha,
        repo,
        token,
      });
      if (mismatch !== undefined) return ["rejected", `rejected: ${mismatch}`];
      const evalIds = evalIdsAt(sha);
      const plan = planFor({ metadata, sha, evalIds });
      const archivePath = metadata.path.replace(/metadata\.json$/, metadata.files.archive);
      const archive = await store.read(archivePath);
      if (archive === null) throw new Error(`${metadata.path} has no archive next to it.`);
      stageLeg({ archive, legsDir: temp.path, leg: plan.legs[0], sha, evalIds });
      const legs = readLegs(plan, temp.path);
      const run = { plan, legs, githubRunId: String(runId), runAttempt: attempt };
      const { records } = buildRecords(run);
      const outcomes = records.map(
        (record) => `${record.eval_id}=${record.verdict ?? record.missing}`,
      );
      if (!dryRun) {
        await publishRun({
          ...run,
          recordsJsonl: jsonl(records),
          // e2e-vercel ran no build, start, or dev-startup probes.
          frameworkRecordsJsonl: "",
          eveVersion: metadata.eve_version,
          store,
          root: ROOT,
          source: {
            kind: "e2e-vercel-release-pr",
            repository: repo,
            pull_request: pull.number,
            archive: archivePath,
            artifact_sha256: metadata.artifact.sha256,
            head_sha: metadata.workflow_run.head_sha,
          },
        });
      }
      return ["imported", `${dryRun ? "would import" : "imported"} ${outcomes.join(" ")}`];
    });
  }
  console.error(
    `${dryRun ? "Would import" : "Imported"} ${counts.imported}, skipped ${counts.skipped}, rejected ${counts.rejected}, failed ${counts.failed}.`,
  );
  if (counts.failed > 0) process.exitCode = 1;
}
