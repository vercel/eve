import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    variables?: {
      input: { branch: { branchName: string }; fileChanges: { additions: { path: string }[] } };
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
  dir = await mkdtemp(join(tmpdir(), "eve-git-merge-"));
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
  await writeFile(join(work, "shared.txt"), "base\n");
  await writeFile(join(work, "tool.sh"), "#!/bin/sh\n");
  await chmod(join(work, "tool.sh"), 0o755);
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "main");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("--merge merges on GitHub, keeps shallow history mergeable, handles 204/409, and works outside a repo", async () => {
  await commitOn("feature", { "feature.txt": "feature\n" });
  await commitOn("main", { "main-only.txt": "from main\n" });

  const shallow = join(dir, "shallow");
  await git(
    dir,
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    "feature",
    `file://${remote}`,
    shallow,
  );
  await writeFile(join(shallow, "untracked.txt"), "preserve me\n");

  const args = ["--repo", "owner/repo", "--branch", "feature", "--merge", "main"];
  const { stdout } = await run([...args, "-b", "Co-authored-by: bot <bot@example.test>"], shallow);
  const mergeOid = stdout.trim();
  assert.equal((await git(remote, "show", "-s", "--format=%P", mergeOid)).split(" ").length, 2);
  assert.match(
    await git(remote, "show", "-s", "--format=%B", mergeOid),
    /Merge main into feature\n\nCo-authored-by: bot <bot@example\.test>/u,
  );
  assert.equal(await git(shallow, "rev-parse", "HEAD"), mergeOid);
  assert.equal(await git(shallow, "symbolic-ref", "--short", "HEAD"), "feature");
  assert.equal(await readFile(join(shallow, "main-only.txt"), "utf8"), "from main\n");
  assert.equal(await git(shallow, "status", "--porcelain"), "?? untracked.txt");

  assert.equal((await run(args, shallow)).stdout.trim(), mergeOid);

  await commitOn("main", { "main-two.txt": "second main\n" });
  await git(shallow, "fetch", "--quiet", "origin", "main");
  assert.equal(
    await git(shallow, "merge-base", "HEAD", "FETCH_HEAD"),
    await git(remote, "rev-parse", "main~1"),
  );

  const nonRepo = join(dir, "no-repo");
  await mkdir(nonRepo);
  const remoteOnly = await run(args, nonRepo);
  assert.equal(await git(remote, "rev-parse", "feature"), remoteOnly.stdout.trim());

  await commitOn("feature", { "shared.txt": "feature side\n" });
  await commitOn("main", { "shared.txt": "main side\n" });
  const before = await git(remote, "rev-parse", "feature");
  await assert.rejects(run(args), stderrMatches(/merge conflict.*git merge main/u));
  assert.equal(await git(remote, "rev-parse", "feature"), before);
});

test("publishes a resolved conflict as prep, two-parent merge, and resolution commits with trailers", async () => {
  await commitOn("main", {
    "mod-del.txt": "base\n",
    "del-mod.txt": "base\n",
    "ren.txt": "line1\nline2\nline3\nline4\nline5\n",
    "ren2.txt": "alpha\nbeta\ngamma\ndelta\nepsilon\n",
  });
  const featureHead = await commitOn("feature", {
    "shared.txt": "feature\n",
    "add-add.txt": "feature add\n",
    "mod-del.txt": "feature edit\n",
    "del-mod.txt": null,
    "ren.txt": "line1-feature\nline2\nline3\nline4\nline5\n",
    "ren2.txt": null,
    "ren2-feature.txt": "alpha\nbeta\ngamma\ndelta\nepsilon\n",
    df: "feature file\n",
    "feature-only.txt": "keep feature only\n",
  });
  const mainHead = await commitOn("main", {
    "shared.txt": "main\n",
    "add-add.txt": "main add\n",
    "mod-del.txt": null,
    "del-mod.txt": "main edit\n",
    "ren.txt": null,
    "ren-moved.txt": "line1-main\nline2\nline3\nline4\nline5\n",
    "ren2.txt": null,
    "ren2-main.txt": "alpha\nbeta\ngamma\ndelta\nepsilon\n",
    "df/child.txt": "main dir\n",
    "main-only.txt": "unrelated main file\n",
  });

  await mergeMain();
  await resolve({
    "shared.txt": "resolved both\n",
    "add-add.txt": "resolved add-add\n",
    "mod-del.txt": "keep modified\n",
    "del-mod.txt": null,
    "ren-moved.txt": "line1-resolved\nline2\nline3\nline4\nline5\n",
    "ren.txt": null,
    "ren2-main.txt": null,
    df: "keep file\n",
  });
  const expectedTree = await git(work, "write-tree");

  const body =
    "Resolved main conflicts.\n\nSigned-off-by: Alice <alice@example.test>\nCo-authored-by: bot <bot@example.test>";
  const { stdout } = await run([
    "--repo",
    "owner/repo",
    "--branch",
    "feature",
    "-m",
    "Merge main",
    "-b",
    body,
  ]);
  const finalOid = stdout.trim();

  assert.equal(await git(remote, "rev-parse", "feature"), finalOid);
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal(await git(remote, "merge-base", "feature", "main"), mainHead);
  const commits = (
    await git(remote, "rev-list", "--first-parent", `${featureHead}..${finalOid}`)
  ).split("\n");
  assert.equal(commits.length, 3);
  assert.deepEqual(
    (await git(remote, "show", "-s", "--format=%P", commits[1]!)).split(" ")[1],
    mainHead,
  );
  for (const sha of commits) {
    const message = await git(remote, "show", "-s", "--format=%B", sha);
    assert.match(message, /Signed-off-by: Alice <alice@example\.test>/u);
    assert.match(message, /Co-authored-by: bot <bot@example\.test>/u);
  }
  const uploaded = (await readRequests()).flatMap(
    (r) => r.body?.variables?.input.fileChanges.additions.map((a) => a.path) ?? [],
  );
  assert.ok(!uploaded.includes("main-only.txt") && !uploaded.includes("feature-only.txt"));
  const writes = await readRequests();
  assert.ok(
    writes.every(
      (r) => r.pathname !== "/graphql" || r.body?.variables?.input.branch.branchName !== "feature",
    ),
  );
  assert.equal(
    writes.filter((r) => r.method === "PATCH" && r.pathname.endsWith("/heads/feature")).length,
    1,
  );
  assert.equal(await tempBranches(), "");
  assert.equal(await git(work, "rev-parse", "HEAD"), finalOid);
  assert.equal(await git(work, "status", "--porcelain"), "");
  assert.equal(await git(work, "rev-parse", "origin/feature"), finalOid);
  assert.equal(await git(work, "for-each-ref", "refs/remotes/origin/gh-signed-commit/"), "");
  await assert.rejects(git(work, "rev-parse", "--verify", "MERGE_HEAD"));
});

test("a clean local merge publishes one merge commit, plus a commit for extra staged edits", async () => {
  await commitOn("feature", { "feature.txt": "feature\n" });
  await commitOn("main", { "main-only.txt": "main\n" });
  await git(work, "checkout", "--quiet", "feature");
  await git(work, "merge", "--quiet", "--no-commit", "--no-ff", "main");
  const first = await run(["--repo", "owner/repo", "--branch", "feature"]);
  assert.equal(await git(work, "rev-parse", "HEAD"), first.stdout.trim());
  assert.equal((await git(remote, "show", "-s", "--format=%P", "feature")).split(" ").length, 2);
  assert.equal((await readRequests()).filter((r) => r.pathname === "/graphql").length, 0);

  await writeFile(log, "");
  await commitOn("main", { "main-two.txt": "main2\n" });
  await git(work, "checkout", "--quiet", "feature");
  await git(work, "merge", "--quiet", "--no-commit", "--no-ff", "main");
  await resolve({ "feature.txt": "adapted to main2\n" });
  const expectedTree = await git(work, "write-tree");
  await run(["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main 2"]);
  assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  assert.equal((await readRequests()).filter((r) => r.pathname === "/graphql").length, 1);
});

for (const [name, setup, error] of [
  [
    "unresolved conflicts",
    async () => {
      await conflictOnShared();
    },
    /unresolved merge conflicts remain/u,
  ],
  [
    "a merge head GitHub does not have",
    async () => {
      await commitOn("feature", { "shared.txt": "feature\n" });
      await git(work, "checkout", "--quiet", "-b", "local-only", "main");
      await writeFile(join(work, "shared.txt"), "local only\n");
      await git(work, "commit", "--quiet", "-am", "never pushed");
      await git(work, "checkout", "--quiet", "feature");
      await assert.rejects(git(work, "merge", "local-only"));
      await resolve({ "shared.txt": "resolved\n" });
    },
    /is not on GitHub/u,
  ],
  [
    "a mode change only the merged branch made",
    async () => {
      await commitOn("main", { "x.sh": "#!/bin/sh\n" });
      await commitOn("feature", { "shared.txt": "feature\n" });
      await git(work, "checkout", "--quiet", "main");
      await writeFile(join(work, "shared.txt"), "main\n");
      await chmod(join(work, "x.sh"), 0o755);
      await git(work, "commit", "--quiet", "-am", "main conflict and mode");
      await git(work, "push", "--quiet", "origin", "main");
      await mergeMain();
      await chmod(join(work, "x.sh"), 0o644);
      await resolve({ "shared.txt": "resolved\n" });
    },
    /cannot safely publish "x\.sh"/u,
  ],
  [
    "a conflict the prep commit cannot remove",
    async () => {
      await commitOn("main", { "x/a.txt": "a\n" });
      await commitOn("feature", { "shared.txt": "feature\n", "x/new.txt": "new\n" });
      await commitOn("main", { "shared.txt": "main\n", "x/a.txt": null, "y/a.txt": "a\n" });
      await mergeMain();
      await git(work, "add", "-A");
      await resolve({ "shared.txt": "resolved\n" });
    },
    /GitHub's merge would still conflict/u,
  ],
  [
    "a local HEAD behind the remote branch",
    async () => {
      await conflictOnShared();
      await resolve({ "shared.txt": "resolved\n" });
      const other = join(dir, "other");
      await git(dir, "clone", "--quiet", "--branch", "feature", `file://${remote}`, other);
      await writeFile(join(other, "extra.txt"), "remote moved\n");
      await git(other, "add", "extra.txt");
      await git(other, "commit", "--quiet", "-m", "concurrent push");
      await git(other, "push", "--quiet", "origin", "feature");
    },
    /does not match remote feature/u,
  ],
] as const) {
  test(`rejects ${name} before writing to GitHub`, async () => {
    await setup();
    const before = await git(remote, "rev-parse", "feature");
    await writeFile(log, "");
    await assert.rejects(
      run(["--repo", "owner/repo", "--branch", "feature"]),
      stderrMatches(error),
    );
    assert.equal(await git(remote, "rev-parse", "feature"), before);
    assert.deepEqual(
      (await readRequests()).filter((r) => r.method !== "GET"),
      [],
    );
  });
}

for (const [name, env] of [
  ["a resolution commit that fails", { FAKE_FAIL_RESOLVE: "1" }],
  ["a resolution GitHub stores with a different tree", { FAKE_DROP_MODE: "1" }],
  ["an unverified merge", { FAKE_VERIFIED: "false" }],
  ["a push that lands during the merge", { FAKE_PUSH_BEFORE_MERGE: "feature" }],
] as const) {
  test(`leaves the branch untouched after ${name}`, async () => {
    await conflictOnShared();
    await resolve({ "shared.txt": "resolved\n" });
    await writeFile(join(work, "tool.sh"), "#!/bin/sh\necho resolved\n");
    await git(work, "add", "tool.sh");
    const before = await git(remote, "rev-parse", "feature");
    const args = ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main"];
    await assert.rejects(
      run(args, work, env),
      stderrMatches(
        "FAKE_PUSH_BEFORE_MERGE" in env ? /feature now points at \w+/u : /feature was not changed/u,
      ),
    );
    assert.equal(await tempBranches(), "");
    if ("FAKE_PUSH_BEFORE_MERGE" in env) {
      assert.equal(await git(remote, "rev-parse", "feature^"), before);
      assert.equal(await git(remote, "show", "feature:bob.txt"), "bob");
      return;
    }
    assert.equal(await git(remote, "rev-parse", "feature"), before);
    const expectedTree = await git(work, "write-tree");
    await run(args);
    assert.equal(await git(remote, "rev-parse", "feature^{tree}"), expectedTree);
  });
}

for (const [phase, outcome] of [
  ["lookup", "not_attempted"],
  ["create", "base_created"],
  ["commit", "unchanged"],
  ["body", "changed"],
  ["readback", "unknown"],
  ["sync", "published"],
  ["merge", "unchanged"],
] as const) {
  test(`reports ${outcome} after a ${phase} timeout without replaying the write`, async () => {
    const args = ["--repo", "owner/repo", "--branch", "feature", "-m", "test"];
    if (phase !== "create") await commitOn("feature", { "feature.txt": "feature\n" });
    if (phase === "merge") args.push("--merge", "main");
    else await resolve({ "shared.txt": "staged\n" });
    const staged = await git(work, "write-tree");
    await assert.rejects(run(args, work, { FAKE_TIMEOUT: phase }), (error: { stderr: string }) => {
      const status = error.stderr
        .split("\n")
        .find((line) => line.startsWith("gh-signed-commit-status: "));
      assert.ok(status, error.stderr);
      const report = JSON.parse(status.slice("gh-signed-commit-status: ".length));
      assert.equal(report.destination, outcome);
      assert.ok(report.events.length);
      assert.ok(report.next);
      return true;
    });
    const writes = (await readRequests()).filter(
      (r) =>
        r.pathname.endsWith("/merges") ||
        JSON.stringify(r.body ?? {}).includes("CreateCommitOnBranch"),
    );
    assert.equal(writes.length, phase === "lookup" || phase === "create" ? 0 : 1);
    assert.equal(await git(work, "write-tree"), staged);
    if (["body", "readback", "sync"].includes(phase))
      assert.equal(await git(remote, "rev-parse", "feature^{tree}"), staged);
  });
}

test("distinguishes a direct rule timeout from a conflict and reports a concurrent push", async () => {
  await conflictOnShared();
  const args = ["--repo", "owner/repo", "--branch", "feature", "--merge", "main"];
  await assert.rejects(
    run(args, dir, { FAKE_MERGE_RULE: "timeout" }),
    stderrMatches(/Timed out validating the rule/u),
  );
  await resolve({ "shared.txt": "resolved\n" });
  await writeFile(log, "");
  await assert.rejects(
    run(args, work, { FAKE_MERGE_RULE: "timeout", FAKE_PUSH_BEFORE_MERGE: "feature" }),
    (error: { stderr: string }) => {
      assert.match(error.stderr, /feature now points at/u);
      assert.match(error.stderr, /"destination":"not_attempted"/u);
      assert.match(error.stderr, /"kind":"rejected"/u);
      return true;
    },
  );
  assert.equal((await readRequests()).filter((r) => r.pathname.endsWith("/merges")).length, 1);
  assert.equal(await git(remote, "show", "feature:bob.txt"), "bob");
  assert.equal(await tempBranches(), "");
});

for (const direction of ["502", "malformed"]) {
  test(`cleans up when GitHub creates the temporary ref but returns ${direction}`, async () => {
    await conflictOnShared();
    await resolve({ "shared.txt": "resolved\n" });
    const tree = await git(work, "write-tree");
    const head = await git(work, "rev-parse", "HEAD");
    await assert.rejects(
      run(["--repo", "owner/repo", "--branch", "feature"], work, {
        FAKE_MERGE_RULE: "timeout",
        FAKE_LOST_CREATE: direction,
      }),
      stderrMatches(direction === "502" ? /502/u : /invalid_response/u),
    );
    assert.equal(await tempBranches(), "");
    assert.equal(await git(remote, "rev-parse", "feature"), head);
    assert.equal(await git(work, "write-tree"), tree);
  });
}

for (const result of ["timeout", "late", "deny", "transport"] as const) {
  test(`reconciles the final ref update: ${result}`, async () => {
    await conflictOnShared();
    await resolve({ "shared.txt": "resolved\n" });
    const tree = await git(work, "write-tree");
    const original = await git(work, "rev-parse", "HEAD");
    const main = await git(work, "rev-parse", "MERGE_HEAD");
    const publish = run(["--repo", "owner/repo", "--branch", "feature", "--merge", main], work, {
      FAKE_PATCH: result,
    });
    if (result === "late") {
      const { stdout } = await publish;
      assert.equal(await git(remote, "rev-parse", "feature"), stdout.trim());
      assert.equal(await git(work, "rev-parse", "HEAD^{tree}"), tree);
    } else {
      await assert.rejects(
        publish,
        stderrMatches(result === "deny" ? /403.*Denied/u : /"destination":"unchanged"/u),
      );
      assert.equal(await git(remote, "rev-parse", "feature"), original);
      assert.equal(await git(work, "rev-parse", "HEAD"), original);
      assert.equal(await git(work, "rev-parse", "MERGE_HEAD"), main);
      assert.equal(await git(work, "write-tree"), tree);
    }
    assert.equal(await tempBranches(), "");
  });
}

test("a cleanup timeout does not turn a completed merge into a retry", async () => {
  await conflictOnShared();
  await resolve({ "shared.txt": "resolved\n" });
  const { stdout, stderr } = await run(["--repo", "owner/repo", "--branch", "feature"], work, {
    FAKE_TIMEOUT: "cleanup",
  });
  assert.equal(await git(remote, "rev-parse", "feature"), stdout.trim());
  assert.match(stderr, /"destination":"published"/u);
  assert.match(stderr, /"completed":true/u);
  assert.match(stderr, /Do not replay/u);
});

test("does not treat ref names containing timeout as timeouts", async () => {
  await conflictOnShared();
  await resolve({ "shared.txt": "resolved\n" });
  await assert.rejects(
    run(["--repo", "owner/repo", "--branch", "feature", "--merge", "release/timeout-fix"]),
    (error: { stderr: string }) => {
      assert.match(error.stderr, /does not match active MERGE_HEAD/u);
      assert.doesNotMatch(error.stderr, /gh-signed-commit-status/u);
      return true;
    },
  );
});

test("reports the rule failure and preserves the resolution without starting another merge", async () => {
  await conflictOnShared();
  await resolve({ "shared.txt": "resolved\n" });
  const tree = await git(work, "write-tree");
  await assert.rejects(
    run(["--repo", "owner/repo", "--branch", "feature"], work, { FAKE_MERGE_RULE: "timeout" }),
    (error: { stderr: string }) => {
      assert.match(error.stderr, /ABC:123/u);
      assert.match(error.stderr, /Timed out validating the rule/u);
      assert.doesNotMatch(error.stderr, /signing key|merge conflict/u);
      return true;
    },
  );
  assert.equal((await readRequests()).filter((r) => r.pathname.endsWith("/merges")).length, 1);
  assert.equal(await git(work, "write-tree"), tree);
  assert.equal(await tempBranches(), "");
});

test("publishes to the named branch even when its name contains #", async () => {
  await commitOn("main#hotfix", { "shared.txt": "hotfix\n" });
  const main = await commitOn("main", { "shared.txt": "main\n" });
  await git(work, "checkout", "--quiet", "main#hotfix");
  await assert.rejects(git(work, "merge", "main"));
  await resolve({ "shared.txt": "resolved\n" });
  const expectedTree = await git(work, "write-tree");
  await run(["--repo", "owner/repo", "--branch", "main#hotfix", "-m", "Merge main"]);
  assert.equal(await git(remote, "rev-parse", "main"), main);
  assert.equal(await git(remote, "rev-parse", "main#hotfix^{tree}"), expectedTree);
});

async function commitOn(branch: string, files: Record<string, string | null>) {
  const exists = await git(work, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(
    () => "",
  );
  await git(work, "checkout", "--quiet", ...(exists ? [branch] : ["-b", branch, "main"]));
  await git(work, "pull", "--quiet", "--no-rebase", "origin", branch).catch(() => "");
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await rm(join(work, path), { force: true });
    else {
      await mkdir(join(work, path, ".."), { recursive: true });
      await writeFile(join(work, path), content);
    }
  }
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", `${branch} change`);
  await git(work, "push", "--quiet", "origin", branch);
  return git(work, "rev-parse", "HEAD");
}

async function mergeMain() {
  await git(work, "checkout", "--quiet", "feature");
  await assert.rejects(git(work, "merge", "main"));
}

async function conflictOnShared() {
  await commitOn("feature", { "shared.txt": "feature\n" });
  await commitOn("main", { "shared.txt": "main\n" });
  await mergeMain();
}

async function resolve(files: Record<string, string | null>) {
  for (const [path, content] of Object.entries(files)) {
    await rm(join(work, path), { recursive: true, force: true });
    if (content !== null) await writeFile(join(work, path), content);
  }
  await git(work, "add", "-A");
}

function tempBranches() {
  return git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/gh-signed-commit/");
}

function stderrMatches(pattern: RegExp) {
  return (error: unknown) => pattern.test(String((error as { stderr?: string }).stderr));
}

async function readRequests(): Promise<LoggedRequest[]> {
  return (await readFile(log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedRequest);
}

function run(args: string[], cwd = work, extra: Record<string, string> = {}) {
  return execFileAsync(process.execPath, [script, ...args], {
    cwd,
    env: {
      ...extra,
      ...ENV,
      GH_TOKEN: "not-used",
      NODE_OPTIONS: `--require=${preload}`,
      FAKE_REMOTE: remote,
      FAKE_LOG: log,
    },
  });
}
