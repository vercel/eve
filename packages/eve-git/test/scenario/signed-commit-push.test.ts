import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, test } from "node:test";

import { GH_SIGNED_COMMIT_SOURCE } from "../../extension/lib/signed-commit.ts";
import { ENV, FAKE_GITHUB, git } from "./fake-github.ts";

const execFileAsync = promisify(execFile);

interface LoggedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly body?: {
    query?: string;
    variables?: {
      input?: {
        branch?: { branchName: string };
        refUpdates?: {
          afterOid: string;
          beforeOid?: string;
          force?: boolean;
          name: string;
        }[];
      };
    };
  };
}

let dir: string;
let remote: string;
let work: string;
let log: string;
let script: string;
let preload: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eve-git-push-"));
  remote = join(dir, "remote.git");
  work = join(dir, "work");
  log = join(dir, "requests.jsonl");
  script = join(dir, "gh-signed-commit.cjs");
  preload = join(dir, "github.cjs");
  await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
  await writeFile(preload, FAKE_GITHUB);
  await writeFile(log, "");
  await git(dir, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  await git(dir, "clone", "--quiet", `file://${remote}`, work);
  await writeFile(join(work, "base.txt"), "base\n");
  await writeFile(join(work, "run.sh"), "#!/bin/sh\necho base\n");
  await chmod(join(work, "run.sh"), 0o755);
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "main");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("--push replays rebased commits onto a new base with --force-with-lease and preserves trailers and untracked files", async () => {
  await git(work, "checkout", "--quiet", "-b", "feature");
  await writeFile(join(work, "a.txt"), "one\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "--quiet", "-m", "feat: add a\n\nDetailed body.");
  await writeFile(join(work, "b.txt"), "two\n");
  await git(work, "add", "b.txt");
  await git(work, "commit", "--quiet", "-m", "feat: add b");
  await git(work, "push", "--quiet", "origin", "feature");
  const oldRemoteFeature = await git(remote, "rev-parse", "feature");

  await git(work, "checkout", "--quiet", "main");
  await writeFile(join(work, "main.txt"), "upstream\n");
  await git(work, "add", "main.txt");
  await git(work, "commit", "--quiet", "-m", "chore: move main");
  await git(work, "push", "--quiet", "origin", "main");
  const mainHead = await git(remote, "rev-parse", "main");

  await git(work, "checkout", "--quiet", "feature");
  await git(work, "rebase", "--quiet", "main");
  const expectedTree = await git(work, "rev-parse", "HEAD^{tree}");
  await writeFile(join(work, "untracked.txt"), "keep me\n");

  const { stdout } = await run([
    "--repo",
    "owner/repo",
    "--push",
    "--branch",
    "feature",
    "--force-with-lease",
    "-b",
    "Co-authored-by: Bot <bot@example.test>",
  ]);
  const signedTip = stdout.trim();

  assert.equal(await git(remote, "rev-parse", "feature"), signedTip);
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(remote, "rev-parse", "feature~2"), mainHead);
  assert.equal(await git(work, "rev-parse", "HEAD"), signedTip);
  assert.equal(await git(work, "rev-parse", "origin/feature"), signedTip);
  assert.equal(await git(work, "status", "--porcelain"), "?? untracked.txt");
  assert.equal(await readFile(join(work, "untracked.txt"), "utf8"), "keep me\n");
  assert.match(
    await git(remote, "show", "-s", "--format=%B", "feature~1"),
    /^feat: add a\n\nDetailed body\.\n\nCo-authored-by: Bot <bot@example\.test>$/u,
  );
  assert.match(
    await git(remote, "show", "-s", "--format=%B", "feature"),
    /^feat: add b\n\nCo-authored-by: Bot <bot@example\.test>$/u,
  );
  assert.equal(await tempBranches(), "");

  const updates = (await requests())
    .filter((entry) => entry.body?.query?.includes("mutation UpdateRefs"))
    .flatMap((entry) => entry.body?.variables?.input?.refUpdates ?? []);
  assert.deepEqual(updates, [
    {
      afterOid: signedTip,
      beforeOid: oldRemoteFeature,
      force: true,
      name: "refs/heads/feature",
    },
  ]);
});

test("--push signs a multi-branch stack atomically without duplicating shared commits and stays idempotent", async () => {
  await git(work, "checkout", "--quiet", "-b", "stack-1");
  await writeFile(join(work, "s1.txt"), "layer 1\n");
  await git(work, "add", "s1.txt");
  await git(work, "commit", "--quiet", "-m", "stack layer 1");
  await git(work, "push", "--quiet", "origin", "stack-1");

  await git(work, "checkout", "--quiet", "-b", "stack-2");
  await writeFile(join(work, "s2.txt"), "layer 2\n");
  await git(work, "add", "s2.txt");
  await git(work, "commit", "--quiet", "-m", "stack layer 2");
  await git(work, "push", "--quiet", "origin", "stack-2");

  await git(work, "checkout", "--quiet", "-b", "stack-3");
  await writeFile(join(work, "s3.txt"), "layer 3\n");
  await git(work, "add", "s3.txt");
  await git(work, "commit", "--quiet", "-m", "stack layer 3");
  await git(work, "push", "--quiet", "origin", "stack-3");

  await git(work, "checkout", "--quiet", "stack-1");
  await writeFile(join(work, "s1.txt"), "layer 1 amended\n");
  await git(work, "add", "s1.txt");
  await git(work, "commit", "--quiet", "--amend", "-m", "stack layer 1 amended");

  await git(work, "checkout", "--quiet", "stack-2");
  await git(work, "rebase", "--quiet", "--onto", "stack-1", "origin/stack-1");
  await git(work, "checkout", "--quiet", "stack-3");
  await git(work, "rebase", "--quiet", "--onto", "stack-2", "origin/stack-2");

  const args = [
    "--repo",
    "owner/repo",
    "--push",
    "--branch",
    "stack-1",
    "--branch",
    "stack-2",
    "--branch",
    "stack-3",
    "--force-with-lease",
  ];
  const { stdout } = await run(args);
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 3);
  const [tip1, tip2, tip3] = lines.map((line) => line.split(" ")[1]!);

  assert.equal(await git(remote, "rev-parse", "stack-1"), tip1);
  assert.equal(await git(remote, "rev-parse", "stack-2"), tip2);
  assert.equal(await git(remote, "rev-parse", "stack-3"), tip3);
  assert.equal(await git(remote, "rev-parse", "stack-2~1"), tip1);
  assert.equal(await git(remote, "rev-parse", "stack-3~1"), tip2);
  assert.equal(await git(work, "rev-parse", "stack-1"), tip1);
  assert.equal(await git(work, "rev-parse", "stack-2"), tip2);
  assert.equal(await git(work, "rev-parse", "HEAD"), tip3);
  assert.equal(await tempBranches(), "");

  const logged = await requests();
  const commitCalls = logged.filter((entry) =>
    entry.body?.query?.includes("mutation CreateCommitOnBranch"),
  );
  assert.equal(commitCalls.length, 3);
  const updateCalls = logged.filter((entry) => entry.body?.query?.includes("mutation UpdateRefs"));
  assert.equal(updateCalls.length, 1);

  await writeFile(log, "");
  const second = await run(args);
  assert.equal(second.stdout, stdout);
  assert.equal(
    (await requests()).filter((entry) => entry.body?.query?.includes("mutation")).length,
    0,
  );
});

test("--push handles forked branches sharing a base commit in one atomic update", async () => {
  await git(work, "checkout", "--quiet", "-b", "shared");
  await writeFile(join(work, "common.txt"), "shared\n");
  await git(work, "add", "common.txt");
  await git(work, "commit", "--quiet", "-m", "shared commit");

  await git(work, "checkout", "--quiet", "-b", "branch-a");
  await writeFile(join(work, "a.txt"), "a\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "--quiet", "-m", "commit a");

  await git(work, "checkout", "--quiet", "shared");
  await git(work, "checkout", "--quiet", "-b", "branch-b");
  await writeFile(join(work, "b.txt"), "b\n");
  await git(work, "add", "b.txt");
  await git(work, "commit", "--quiet", "-m", "commit b");

  const { stdout } = await run([
    "--repo",
    "owner/repo",
    "--push",
    "--branch",
    "branch-a",
    "--branch",
    "branch-b",
  ]);
  const [tipA, tipB] = stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[1]!);

  assert.equal(await git(remote, "rev-parse", "branch-a"), tipA);
  assert.equal(await git(remote, "rev-parse", "branch-b"), tipB);
  assert.equal(
    await git(remote, "rev-parse", "branch-a~1"),
    await git(remote, "rev-parse", "branch-b~1"),
  );
  assert.equal(await tempBranches(), "");
  assert.equal(
    (await requests()).filter((entry) =>
      entry.body?.query?.includes("mutation CreateCommitOnBranch"),
    ).length,
    3,
  );
});

test("--push enforces fast-forward without lease, rejects stale or racing leases atomically, and blocks force-push on default branch", async () => {
  await git(work, "checkout", "--quiet", "-b", "feat-1");
  await writeFile(join(work, "f1.txt"), "v1\n");
  await git(work, "add", "f1.txt");
  await git(work, "commit", "--quiet", "-m", "f1 v1");
  await git(work, "push", "--quiet", "origin", "feat-1");
  const initialF1 = await git(remote, "rev-parse", "feat-1");

  await git(work, "checkout", "--quiet", "-b", "feat-2");
  await writeFile(join(work, "f2.txt"), "v1\n");
  await git(work, "add", "f2.txt");
  await git(work, "commit", "--quiet", "-m", "f2 v1");
  await git(work, "push", "--quiet", "origin", "feat-2");
  const initialF2 = await git(remote, "rev-parse", "feat-2");

  await git(work, "checkout", "--quiet", "feat-1");
  await writeFile(join(work, "f1.txt"), "v2\n");
  await git(work, "add", "f1.txt");
  await git(work, "commit", "--quiet", "--amend", "-m", "f1 v2");
  const localF1 = await git(work, "rev-parse", "feat-1");

  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "feat-1"]),
    stderrMatches(/not a fast-forward.*--force-with-lease/u),
  );
  assert.equal(await git(remote, "rev-parse", "feat-1"), initialF1);

  await assert.rejects(
    run([
      "--repo",
      "owner/repo",
      "--push",
      "--branch",
      "feat-1",
      "--force-with-lease=feat-1:" + "a".repeat(40),
    ]),
    stderrMatches(/stale remote ref for feat-1/u),
  );

  await git(work, "checkout", "--quiet", "feat-2");
  await git(work, "rebase", "--quiet", "--onto", "feat-1", "origin/feat-1");
  const localF2 = await git(work, "rev-parse", "feat-2");

  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--push",
        "--branch",
        "feat-1",
        "--branch",
        "feat-2",
        "--force-with-lease",
      ],
      work,
      { FAKE_PUSH_BEFORE_UPDATE_REFS: "feat-2" },
    ),
    stderrMatches(/GitHub ref update failed/u),
  );
  assert.equal(await git(remote, "rev-parse", "feat-1"), initialF1);
  assert.notEqual(await git(remote, "rev-parse", "feat-2"), initialF2);
  assert.equal(await git(work, "rev-parse", "feat-1"), localF1);
  assert.equal(await git(work, "rev-parse", "feat-2"), localF2);
  assert.equal(await tempBranches(), "");

  await git(work, "checkout", "--quiet", "main");
  await writeFile(join(work, "base.txt"), "rewritten\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "--quiet", "--amend", "-m", "rewritten main");
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "main", "--force-with-lease"]),
    stderrMatches(/cannot force-push the default branch main/u),
  );
});

test("--push rejects unsupported file modes and merge commits before writing to GitHub, and supports resetting to an existing remote commit", async () => {
  await git(work, "checkout", "--quiet", "-b", "bad-mode");
  await writeFile(join(work, "new-exec.sh"), "#!/bin/sh\n");
  await chmod(join(work, "new-exec.sh"), 0o755);
  await git(work, "add", "new-exec.sh");
  await git(work, "commit", "--quiet", "-m", "add executable");

  await writeFile(log, "");
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "bad-mode"]),
    stderrMatches(/cannot safely publish/u),
  );
  assert.equal(
    (await requests()).filter(
      (entry) => entry.method !== "GET" && !entry.body?.query?.includes("query ResolvePush"),
    ).length,
    0,
  );

  await git(work, "checkout", "--quiet", "main");
  await git(work, "checkout", "--quiet", "-b", "bad-link");
  await symlink("base.txt", join(work, "link"));
  await git(work, "add", "link");
  await git(work, "commit", "--quiet", "-m", "add symlink");
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "bad-link"]),
    stderrMatches(/cannot safely publish/u),
  );

  await git(work, "checkout", "--quiet", "main");
  await git(work, "checkout", "--quiet", "-b", "merge-branch");
  await writeFile(join(work, "m1.txt"), "m1\n");
  await git(work, "add", "m1.txt");
  await git(work, "commit", "--quiet", "-m", "m1");
  await git(work, "checkout", "--quiet", "main");
  await writeFile(join(work, "m2.txt"), "m2\n");
  await git(work, "add", "m2.txt");
  await git(work, "commit", "--quiet", "-m", "m2");
  await git(work, "checkout", "--quiet", "merge-branch");
  await git(work, "merge", "--quiet", "--no-ff", "main", "-m", "merge main");
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "merge-branch"]),
    stderrMatches(/cannot replay merge commit/u),
  );

  await git(work, "checkout", "--quiet", "main");
  await git(work, "reset", "--hard", "--quiet", "origin/main");
  await git(work, "checkout", "--quiet", "-b", "rewind");
  await writeFile(join(work, "r1.txt"), "r1\n");
  await git(work, "add", "r1.txt");
  await git(work, "commit", "--quiet", "-m", "r1");
  const firstCommit = await git(work, "rev-parse", "HEAD");
  await writeFile(join(work, "r2.txt"), "r2\n");
  await git(work, "add", "r2.txt");
  await git(work, "commit", "--quiet", "-m", "r2");
  await git(work, "push", "--quiet", "origin", "rewind");

  await git(work, "reset", "--hard", "--quiet", firstCommit);
  await writeFile(log, "");
  const { stdout } = await run([
    "--repo",
    "owner/repo",
    "--push",
    "--branch",
    "rewind",
    "--force-with-lease",
  ]);
  assert.equal(stdout.trim(), firstCommit);
  assert.equal(await git(remote, "rev-parse", "rewind"), firstCommit);
  assert.equal(
    (await requests()).filter((entry) =>
      entry.body?.query?.includes("mutation CreateCommitOnBranch"),
    ).length,
    0,
  );
});

test("--push works in a shallow clone without unshallowing", async () => {
  await writeFile(join(work, "extra.txt"), "two\n");
  await git(work, "add", "extra.txt");
  await git(work, "commit", "--quiet", "-m", "second base");
  await git(work, "push", "--quiet", "origin", "main");

  const shallow = join(dir, "shallow");
  await git(dir, "clone", "--quiet", "--depth", "1", `file://${remote}`, shallow);
  await git(shallow, "checkout", "--quiet", "-b", "shallow-feat");
  await writeFile(join(shallow, "s.txt"), "from shallow\n");
  await git(shallow, "add", "s.txt");
  await git(shallow, "commit", "--quiet", "-m", "shallow commit");

  const { stdout } = await run(
    ["--repo", "owner/repo", "--push", "--branch", "shallow-feat"],
    shallow,
  );
  const signedTip = stdout.trim();
  assert.equal(await git(remote, "rev-parse", "shallow-feat"), signedTip);
  assert.equal(await git(shallow, "rev-parse", "HEAD"), signedTip);
  assert.equal(await git(shallow, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(await tempBranches(), "");
});

test("--push preserves executable edits, file deletions, empty commits, deduplicates trailers, and validates lease/flag rules", async () => {
  await git(work, "checkout", "--quiet", "-b", "mixed");
  await writeFile(join(work, "run.sh"), "#!/bin/sh\necho updated\n");
  await rm(join(work, "base.txt"));
  await git(work, "add", "-A");
  await git(
    work,
    "commit",
    "--quiet",
    "-m",
    "edit exec and delete base\n\nCo-authored-by: Bot <bot@example.test>",
  );
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "empty trigger commit");
  const expectedTree = await git(work, "rev-parse", "HEAD^{tree}");

  const { stdout } = await run([
    "--repo",
    "owner/repo",
    "--push",
    "--branch",
    "mixed",
    "--force-with-lease=mixed:",
    "-b",
    "Signed-off-by: Alice <alice@example.test>\nCo-authored-by: Bot <bot@example.test>",
  ]);
  const signedTip = stdout.trim();
  assert.equal(await git(remote, "rev-parse", "mixed"), signedTip);
  assert.equal(await git(remote, "rev-parse", "mixed^{tree}"), expectedTree);
  assert.match(
    await git(remote, "show", "-s", "--format=%B", "mixed~1"),
    /^edit exec and delete base\n\nCo-authored-by: Bot <bot@example\.test>\nSigned-off-by: Alice <alice@example\.test>$/u,
  );
  assert.match(
    await git(remote, "show", "-s", "--format=%B", "mixed"),
    /^empty trigger commit\n\nSigned-off-by: Alice <alice@example\.test>\nCo-authored-by: Bot <bot@example\.test>$/u,
  );

  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "mixed", "--force-with-lease=mixed:"]),
    stderrMatches(/stale remote ref for mixed: expected absent/u),
  );
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "mixed", "--force-with-lease=other"]),
    stderrMatches(/not in --branch list/u),
  );
  await assert.rejects(
    run(["--repo", "owner/repo", "--push", "--branch", "mixed", "-m", "nope"]),
    stderrMatches(/--push cannot be combined/u),
  );
  await assert.rejects(
    run(["--repo", "owner/repo", "--branch", "mixed", "--force-with-lease", "-m", "nope"]),
    stderrMatches(/--force-with-lease requires --push/u),
  );
});

test("--push preserves concurrent local commits or checkouts made during replay", async () => {
  await git(work, "checkout", "--quiet", "-b", "concurrent");
  await writeFile(join(work, "c.txt"), "c\n");
  await git(work, "add", "c.txt");
  await git(work, "commit", "--quiet", "-m", "feat: add c");

  const { stdout, stderr } = await run(
    ["--repo", "owner/repo", "--push", "--branch", "concurrent"],
    work,
    {
      FAKE_LOCAL_CHECKOUT_BRANCH: "switched",
      FAKE_LOCAL_MOVE_BRANCH: "concurrent",
      FAKE_LOCAL_MOVE_WORK: work,
    },
  );
  const signedTip = stdout.trim();

  assert.equal(await git(remote, "rev-parse", "concurrent"), signedTip);
  assert.equal(await git(work, "rev-parse", "origin/concurrent"), signedTip);
  assert.equal(await git(work, "symbolic-ref", "--short", "HEAD"), "switched");
  assert.equal(
    await git(work, "show", "-s", "--format=%s", "concurrent"),
    "concurrent local commit",
  );
  assert.equal(await git(work, "show", "-s", "--format=%s", "HEAD"), "concurrent local commit");
  assert.match(stderr, /local refs\/heads\/concurrent moved concurrently and was left unchanged/u);
});

async function run(args: string[], cwd = work, extra: Record<string, string> = {}) {
  return await execFileAsync(process.execPath, ["--require", preload, script, ...args], {
    cwd,
    env: { ...ENV, FAKE_LOG: log, FAKE_REMOTE: remote, GH_TOKEN: "test-token", ...extra },
  });
}

async function requests(): Promise<LoggedRequest[]> {
  const text = (await readFile(log, "utf8")).trim();
  return text ? text.split("\n").map((line) => JSON.parse(line) as LoggedRequest) : [];
}

async function tempBranches() {
  return await git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/gh-signed-commit/");
}

function stderrMatches(pattern: RegExp) {
  return (error: unknown) => {
    assert.match((error as { stderr?: string }).stderr ?? "", pattern);
    return true;
  };
}
