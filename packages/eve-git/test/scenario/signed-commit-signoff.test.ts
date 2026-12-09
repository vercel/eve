import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    readonly query?: string;
    readonly variables?: {
      readonly input?: {
        readonly branch?: { readonly branchName?: string };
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
  dir = await mkdtemp(join(tmpdir(), "eve-git-signoff-"));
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
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "main");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("rejects a Signed-off-by naming a different person before any GitHub write on commits, server merges, and local merges", async () => {
  const userEnv = {
    FAKE_AUTHOR_NAME: "Ada Example",
    FAKE_AUTHOR_EMAIL: "ada@example.com",
    FAKE_USER_LOGIN: "ada-example",
    FAKE_USER_ID: "1001",
  };
  const fabricated = "Signed-off-by: Linus Example <linus@example.com>";

  await writeFile(join(work, "shared.txt"), "edited\n");
  await git(work, "add", "shared.txt");
  await assert.rejects(
    run(
      ["--repo", "owner/repo", "--branch", "feature", "-m", "fix: bug", "-b", fabricated],
      userEnv,
    ),
    stderrMatches(
      /Signed-off-by "Linus Example <linus@example\.com>" does not match authenticated GitHub author "Ada Example"/u,
    ),
  );
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));
  assert.deepEqual(await writeRequests(), []);
  assert.equal(await tempBranches(), "");

  await git(work, "reset", "--hard", "HEAD");
  const featureHead = await commitOn("feature", { "shared.txt": "feature\n" });
  await commitOn("main", { "main-only.txt": "main\n" });
  await writeFile(log, "");
  await assert.rejects(
    run(
      ["--repo", "owner/repo", "--branch", "feature", "--merge", "main", "-b", fabricated],
      userEnv,
    ),
    stderrMatches(/does not match authenticated GitHub author "Ada Example"/u),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), featureHead);
  assert.deepEqual(await writeRequests(), []);

  await commitOn("main", { "shared.txt": "main\n" });
  await git(work, "checkout", "--quiet", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved\n");
  await git(work, "add", "shared.txt");
  await writeFile(log, "");
  await assert.rejects(
    run(
      ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main", "-b", fabricated],
      userEnv,
    ),
    stderrMatches(
      /does not match authenticated GitHub author "Ada Example".*the staged resolution is preserved/u,
    ),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), featureHead);
  assert.deepEqual(await writeRequests(), []);
  assert.ok(await git(work, "rev-parse", "--verify", "MERGE_HEAD"));
});

test("rejects a Signed-off-by whose email disagrees with GitHub's recorded author before updating or creating the branch", async () => {
  const legacyPrivateEnv = {
    FAKE_AUTHOR_NAME: "Grace Example",
    FAKE_AUTHOR_EMAIL: "grace-example@users.noreply.github.com",
    FAKE_USER_LOGIN: "grace-example",
    FAKE_USER_EMAIL: "",
    FAKE_USER_ID: "1002",
  };
  const wrongEmail = "Signed-off-by: Grace Example <1002+grace-example@users.noreply.github.com>";

  await writeFile(join(work, "shared.txt"), "new branch change\n");
  await git(work, "add", "shared.txt");
  await assert.rejects(
    run(
      ["--repo", "owner/repo", "--branch", "fresh", "-m", "fix: bug", "-b", wrongEmail],
      legacyPrivateEnv,
    ),
    stderrMatches(
      /does not match GitHub commit author "Grace Example <grace-example@users\.noreply\.github\.com>".*Signed-off-by: Grace Example <grace-example@users\.noreply\.github\.com>.*fresh was not created/u,
    ),
  );
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/fresh"));
  assert.equal(await tempBranches(), "");
  assert.equal(await readFile(join(work, "shared.txt"), "utf8"), "new branch change\n");

  await git(work, "reset", "--hard", "HEAD");
  const featureHead = await commitOn("feature", { "shared.txt": "feature\n" });
  await commitOn("main", { "shared.txt": "main\n" });
  await git(work, "checkout", "--quiet", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved\n");
  await git(work, "add", "shared.txt");
  await assert.rejects(
    run(
      ["--repo", "owner/repo", "--branch", "feature", "-m", "Merge main", "-b", wrongEmail],
      legacyPrivateEnv,
    ),
    stderrMatches(
      /Signed-off-by: Grace Example <grace-example@users\.noreply\.github\.com>.*feature was not changed, and the staged resolution is preserved/u,
    ),
  );
  assert.equal(await git(remote, "rev-parse", "feature"), featureHead);
  assert.equal(await tempBranches(), "");
  assert.ok(await git(work, "rev-parse", "--verify", "MERGE_HEAD"));
});

test("-s writes the exact GitHub-recorded Signed-off-by for public, legacy private, and bot tokens without leaking mismatched commits", async () => {
  const publicEnv = {
    FAKE_AUTHOR_NAME: "Ada Example",
    FAKE_AUTHOR_EMAIL: "ada@example.com",
    FAKE_USER_LOGIN: "ada-example",
    FAKE_USER_ID: "1001",
  };
  await writeFile(join(work, "shared.txt"), "public edit\n");
  await git(work, "add", "shared.txt");
  const first = await run(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "public-branch",
      "-s",
      "-m",
      "fix: public",
      "-b",
      "Co-authored-by: bot <bot@example.test>",
    ],
    publicEnv,
  );
  const firstMessage = await git(remote, "show", "-s", "--format=%B", first.stdout.trim());
  assert.equal(
    firstMessage,
    "fix: public\n\nCo-authored-by: bot <bot@example.test>\nSigned-off-by: Ada Example <ada@example.com>",
  );
  assert.equal((await graphqlCommits()).length, 1);
  assert.equal(await tempBranches(), "");

  const legacyPrivateEnv = {
    FAKE_AUTHOR_NAME: "Grace Example",
    FAKE_AUTHOR_EMAIL: "grace-example@users.noreply.github.com",
    FAKE_USER_LOGIN: "grace-example",
    FAKE_USER_EMAIL: "",
    FAKE_USER_ID: "1002",
  };
  await git(work, "checkout", "--quiet", "main");
  await writeFile(join(work, "shared.txt"), "legacy first\n");
  await git(work, "add", "shared.txt");
  await writeFile(log, "");
  const second = await run(
    ["--repo", "owner/repo", "--branch", "private-branch", "--signoff", "-m", "fix: private 1"],
    legacyPrivateEnv,
  );
  const secondOid = second.stdout.trim();
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", secondOid),
    "fix: private 1\n\nSigned-off-by: Grace Example <grace-example@users.noreply.github.com>",
  );
  assert.equal((await graphqlCommits()).length, 2);
  assert.equal(await tempBranches(), "");

  await writeFile(join(work, "shared.txt"), "legacy second\n");
  await git(work, "add", "shared.txt");
  await writeFile(log, "");
  const third = await run(
    ["--repo", "owner/repo", "--branch", "private-branch", "-s", "-m", "fix: private 2"],
    legacyPrivateEnv,
  );
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", third.stdout.trim()),
    "fix: private 2\n\nSigned-off-by: Grace Example <grace-example@users.noreply.github.com>",
  );
  assert.equal((await graphqlCommits()).length, 1);
  assert.equal(await tempBranches(), "");

  const botEnv = {
    FAKE_USER_STATUS: "403",
    FAKE_VIEWER_LOGIN: "my-app[bot]",
    FAKE_USER_ID: "99",
    FAKE_AUTHOR_NAME: "my-app[bot]",
    FAKE_AUTHOR_EMAIL: "99+my-app[bot]@users.noreply.github.com",
  };
  await writeFile(join(work, "shared.txt"), "bot edit\n");
  await git(work, "add", "shared.txt");
  await writeFile(log, "");
  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--branch",
        "bot-branch",
        "-m",
        "fix: bot",
        "-b",
        "Signed-off-by: Linus Example <linus@example.com>",
      ],
      botEnv,
    ),
    stderrMatches(/does not match authenticated GitHub author "my-app\[bot\]"/u),
  );
  assert.deepEqual(await writeRequests(), []);

  const botCommit = await run(
    ["--repo", "owner/repo", "--branch", "bot-branch", "-s", "-m", "fix: bot"],
    botEnv,
  );
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", botCommit.stdout.trim()),
    "fix: bot\n\nSigned-off-by: my-app[bot] <99+my-app[bot]@users.noreply.github.com>",
  );
  assert.equal(await tempBranches(), "");
});

test("-s signs server merges and all commits of a conflict-resolution merge, recovering legacy noreply emails before moving the branch", async () => {
  const legacyPrivateEnv = {
    FAKE_AUTHOR_NAME: "Grace Example",
    FAKE_AUTHOR_EMAIL: "grace-example@users.noreply.github.com",
    FAKE_USER_LOGIN: "grace-example",
    FAKE_USER_EMAIL: "",
    FAKE_USER_ID: "1002",
  };

  await commitOn("feature", { "feature.txt": "feature\n" });
  await commitOn("main", { "main-only.txt": "main\n" });
  await git(work, "checkout", "--quiet", "feature");
  const serverMerge = await run(
    ["--repo", "owner/repo", "--branch", "feature", "--merge", "main", "-s"],
    legacyPrivateEnv,
  );
  const serverOid = serverMerge.stdout.trim();
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", serverOid),
    "Merge main into feature\n\nSigned-off-by: Grace Example <grace-example@users.noreply.github.com>",
  );
  assert.equal(await tempBranches(), "");

  const alreadyMerged = await run(
    ["--repo", "owner/repo", "--branch", "feature", "--merge", "main", "-s"],
    legacyPrivateEnv,
  );
  assert.equal(alreadyMerged.stdout.trim(), serverOid);
  assert.equal(await tempBranches(), "");

  const beforeConflict = await commitOn("feature", { "shared.txt": "feature side\n" });
  await commitOn("main", { "shared.txt": "main side\n" });
  await git(work, "checkout", "--quiet", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved side\n");
  await git(work, "add", "shared.txt");
  const resolved = await run(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "feature",
      "-s",
      "-m",
      "Merge main",
      "-b",
      "Resolved conflict.\n\nCo-authored-by: bot <bot@example.test>",
    ],
    legacyPrivateEnv,
  );
  const finalOid = resolved.stdout.trim();
  const commits = (
    await git(remote, "rev-list", "--first-parent", `${beforeConflict}..${finalOid}`)
  ).split("\n");
  assert.equal(commits.length, 3);
  for (const sha of commits) {
    const message = await git(remote, "show", "-s", "--format=%B", sha);
    assert.match(
      message,
      /^Signed-off-by: Grace Example <grace-example@users\.noreply\.github\.com>$/mu,
    );
    assert.match(message, /^Co-authored-by: bot <bot@example\.test>$/mu);
  }
  assert.equal(await tempBranches(), "");
});

test("rejects malformed trailers, wrong author name, -s paired with a wrong manual sign-off, and missing GitHub author metadata", async () => {
  const userEnv = {
    FAKE_AUTHOR_NAME: "Ada Example",
    FAKE_AUTHOR_EMAIL: "ada@example.com",
    FAKE_USER_LOGIN: "ada-example",
    FAKE_USER_ID: "1001",
  };

  await writeFile(join(work, "shared.txt"), "change\n");
  await git(work, "add", "shared.txt");

  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--branch",
        "feature",
        "-m",
        "fix",
        "-b",
        "Signed-off-by:Ada Example<ada@example.com>",
      ],
      userEnv,
    ),
    stderrMatches(/invalid Signed-off-by trailer/u),
  );
  assert.deepEqual(await readRequests(), []);

  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--branch",
        "feature",
        "-m",
        "fix",
        "-b",
        "Signed-off-by: ada-example <ada@example.com>",
      ],
      userEnv,
    ),
    stderrMatches(/does not match authenticated GitHub author "Ada Example"/u),
  );
  assert.deepEqual(await writeRequests(), []);

  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--branch",
        "feature",
        "-s",
        "-m",
        "fix",
        "-b",
        "Signed-off-by: Ada Example <wrong@example.com>",
      ],
      userEnv,
    ),
    stderrMatches(
      /does not match GitHub commit author "Ada Example <ada@example\.com>".*feature was not created/u,
    ),
  );
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));

  await assert.rejects(
    run(
      [
        "--repo",
        "owner/repo",
        "--branch",
        "feature",
        "-m",
        "fix",
        "-b",
        "Signed-off-by: Ada Example <ada@example.com>\nSigned-off-by: Ada Example <wrong@example.com>",
      ],
      userEnv,
    ),
    stderrMatches(/does not match GitHub commit author "Ada Example <ada@example\.com>"/u),
  );
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));

  await assert.rejects(
    run(["--repo", "owner/repo", "--branch", "feature", "-s", "-m", "fix"], {
      ...userEnv,
      FAKE_OMIT_COMMIT_AUTHOR: "1",
    }),
    stderrMatches(/did not return commit author metadata.*feature was not created/u),
  );
  await assert.rejects(git(remote, "rev-parse", "--verify", "refs/heads/feature"));

  const ok = await run(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "feature",
      "-s",
      "-m",
      "fix",
      "-b",
      "Signed-off-by: Ada Example <ADA@example.com>",
    ],
    userEnv,
  );
  const message = await git(remote, "show", "-s", "--format=%B", ok.stdout.trim());
  assert.equal(message.match(/^Signed-off-by:/gimu)?.length, 1);
  assert.equal(await tempBranches(), "");
});

test("uses GraphQL viewer name on /user 403, ignores indented prose Signed-off-by, and carries multi-line -m sign-offs onto conflict-merge commits", async () => {
  const restrictedUserEnv = {
    FAKE_USER_STATUS: "403",
    FAKE_VIEWER_LOGIN: "ada-example",
    FAKE_VIEWER_NAME: "Ada Example",
    FAKE_USER_ID: "1001",
    FAKE_AUTHOR_NAME: "Ada Example",
    FAKE_AUTHOR_EMAIL: "ada@example.com",
  };
  await writeFile(join(work, "shared.txt"), "restricted token edit\n");
  await git(work, "add", "shared.txt");
  const restricted = await run(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "restricted-branch",
      "-m",
      "fix: restricted",
      "-b",
      "Signed-off-by: Ada Example <ada@example.com>",
    ],
    restrictedUserEnv,
  );
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", restricted.stdout.trim()),
    "fix: restricted\n\nSigned-off-by: Ada Example <ada@example.com>",
  );
  assert.equal(await tempBranches(), "");

  await git(work, "checkout", "--quiet", "main");
  await writeFile(join(work, "shared.txt"), "prose edit\n");
  await git(work, "add", "shared.txt");
  const proseBody =
    "Document DCO handling.\n\nExample:\n  Signed-off-by: Linus Example <linus@example.com>";
  const prose = await run(
    ["--repo", "owner/repo", "--branch", "prose-branch", "-m", "docs: dco", "-b", proseBody],
    restrictedUserEnv,
  );
  assert.equal(
    await git(remote, "show", "-s", "--format=%B", prose.stdout.trim()),
    `docs: dco\n\n${proseBody}`,
  );

  const userEnv = {
    FAKE_AUTHOR_NAME: "Ada Example",
    FAKE_AUTHOR_EMAIL: "ada@example.com",
    FAKE_USER_LOGIN: "ada-example",
    FAKE_USER_ID: "1001",
  };
  const beforeConflict = await commitOn("feature", { "shared.txt": "feature side\n" });
  await commitOn("main", { "shared.txt": "main side\n" });
  await git(work, "checkout", "--quiet", "feature");
  await assert.rejects(git(work, "merge", "main"));
  await writeFile(join(work, "shared.txt"), "resolved side\n");
  await git(work, "add", "shared.txt");
  const merged = await run(
    [
      "--repo",
      "owner/repo",
      "--branch",
      "feature",
      "-m",
      "Merge main\n\nSigned-off-by: Ada Example <ada@example.com>",
      "-b",
      "Co-authored-by: bot <bot@example.test>",
    ],
    userEnv,
  );
  const commits = (
    await git(remote, "rev-list", "--first-parent", `${beforeConflict}..${merged.stdout.trim()}`)
  ).split("\n");
  assert.equal(commits.length, 3);
  for (const sha of commits) {
    const commitMsg = await git(remote, "show", "-s", "--format=%B", sha);
    assert.match(commitMsg, /^Signed-off-by: Ada Example <ada@example\.com>$/mu);
    assert.match(commitMsg, /^Co-authored-by: bot <bot@example\.test>$/mu);
  }
  assert.equal(await tempBranches(), "");
});

async function commitOn(branch: string, files: Record<string, string>) {
  const exists = await git(work, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(
    () => "",
  );
  await git(work, "checkout", "--quiet", ...(exists ? [branch] : ["-b", branch, "main"]));
  await git(work, "pull", "--quiet", "--no-rebase", "origin", branch).catch(() => "");
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(work, path), content);
  }
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", `${branch} change`);
  await git(work, "push", "--quiet", "origin", branch);
  return git(work, "rev-parse", "HEAD");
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

async function writeRequests(): Promise<LoggedRequest[]> {
  return (await readRequests()).filter(
    (r) =>
      r.method !== "GET" &&
      !(
        r.pathname === "/graphql" &&
        typeof r.body?.query === "string" &&
        r.body.query.includes("viewer")
      ),
  );
}

async function graphqlCommits(): Promise<LoggedRequest[]> {
  return (await readRequests()).filter(
    (r) =>
      r.pathname === "/graphql" &&
      typeof r.body?.query === "string" &&
      r.body.query.includes("createCommitOnBranch"),
  );
}

function run(args: string[], extra: Record<string, string> = {}) {
  return execFileAsync(process.execPath, [script, ...args], {
    cwd: work,
    env: {
      ...ENV,
      ...extra,
      GH_TOKEN: "not-used",
      NODE_OPTIONS: `--require=${preload}`,
      FAKE_REMOTE: remote,
      FAKE_LOG: log,
    },
  });
}
