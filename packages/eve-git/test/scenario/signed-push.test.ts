import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  GH_SIGNED_PUSH_SOURCE,
  GIT_SIGNED_SHIM_SOURCE,
} from "../../extension/lib/signed-commit.ts";
import { ENV, FAKE_GITHUB, git } from "./fake-github.ts";

const execFileAsync = promisify(execFile);

async function setupRepo(
  t: test.TestContext,
  options: { readonly shallow?: boolean; readonly remoteUrl?: string } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "eve-signed-push-"));
  t.after(() => rm(dir, { force: true, recursive: true }));

  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const work = join(dir, "work");
  const binDir = join(dir, "bin");
  const shimDir = join(binDir, "git-signed");
  const pushScript = join(binDir, "gh-signed-push");
  const gitShim = join(shimDir, "git");
  const mock = join(dir, "mock-github.cjs");
  const log = join(dir, "requests.jsonl");

  await mkdir(shimDir, { recursive: true });
  await Promise.all([
    writeFile(pushScript, GH_SIGNED_PUSH_SOURCE, { mode: 0o755 }),
    writeFile(gitShim, GIT_SIGNED_SHIM_SOURCE, { mode: 0o755 }),
    writeFile(mock, FAKE_GITHUB),
    writeFile(log, ""),
  ]);
  await chmod(pushScript, 0o755);
  await chmod(gitShim, 0o755);

  await git(dir, "init", "--bare", remote);
  await git(dir, "init", "-b", "main", seed);
  await writeFile(join(seed, "base.txt"), "base\n");
  await git(seed, "add", "base.txt");
  await git(seed, "commit", "-m", "initial commit");
  await git(seed, "remote", "add", "origin", remote);
  await git(seed, "push", "-u", "origin", "main");
  await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");

  if (options.shallow) {
    await git(dir, "clone", "--depth=1", "--single-branch", `file://${remote}`, work);
  } else {
    await git(dir, "clone", remote, work);
  }
  const remoteUrl = options.remoteUrl ?? "https://github.com/owner/repo.git";
  await git(work, "remote", "set-url", "origin", remoteUrl);
  await git(work, "config", `url.${remote}.insteadOf`, remoteUrl);

  const runPush = async (
    args: readonly string[],
    extraEnv: Readonly<Record<string, string>> = {},
    cwd = work,
  ) => {
    const env = {
      ...ENV,
      FAKE_LOG: log,
      FAKE_REMOTE: remote,
      GH_TOKEN: "placeholder-token",
      NODE_OPTIONS: `--require ${mock}`,
      ...extraEnv,
    };
    try {
      const result = await execFileAsync(pushScript, args, { cwd, env });
      return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: failed.code ?? 1,
        stdout: failed.stdout ?? "",
        stderr: failed.stderr ?? "",
      };
    }
  };

  const runShim = async (
    args: readonly string[],
    extraEnv: Readonly<Record<string, string>> = {},
    cwd = work,
  ) => {
    const env = {
      ...ENV,
      EVE_GIT_SIGNED_PUSH: "1",
      FAKE_LOG: log,
      FAKE_REMOTE: remote,
      GH_TOKEN: "placeholder-token",
      NODE_OPTIONS: `--require ${mock}`,
      PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      ...extraEnv,
    };
    try {
      const result = await execFileAsync(gitShim, args, { cwd, env });
      return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: failed.code ?? 1,
        stdout: failed.stdout ?? "",
        stderr: failed.stderr ?? "",
      };
    }
  };

  const requests = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string; pathname: string; body?: unknown });

  const clearLog = () => writeFile(log, "");

  return { dir, remote, seed, work, runPush, runShim, requests, clearLog };
}

test("fast-forwards an existing branch in 2 API calls without a temp branch and preserves worktree edits", async (t) => {
  const { remote, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "a.txt"), "one\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "-m", "add a");

  await clearLog();
  const first = await runPush(["push", "-u", "origin", "feat"]);
  assert.equal(first.exitCode, 0, first.stderr);
  const firstReqs = await requests();
  assert.equal(firstReqs.length, 3);
  assert.equal(
    firstReqs.filter(
      (entry) =>
        entry.pathname === "/graphql" &&
        String((entry.body as { query?: string })?.query).includes("InspectCommits"),
    ).length,
    0,
  );
  assert.equal(
    await git(work, "rev-parse", "feat"),
    await git(remote, "rev-parse", "refs/heads/feat"),
  );
  assert.equal(await git(work, "config", "--get", "branch.feat.remote"), "origin");
  assert.equal(await git(work, "config", "--get", "branch.feat.merge"), "refs/heads/feat");

  await writeFile(join(work, "b.txt"), "two\n");
  await git(work, "add", "b.txt");
  await git(work, "commit", "-m", "add b");
  await writeFile(join(work, "untracked.txt"), "keep me\n");
  await writeFile(join(work, "a.txt"), "dirty unstaged\n");

  await clearLog();
  const second = await runPush(["push"]);
  assert.equal(second.exitCode, 0, second.stderr);

  const afterReqs = await requests();
  assert.equal(afterReqs.length, 2);
  assert.equal(afterReqs.filter((r) => r.pathname.endsWith("/git/refs")).length, 0);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/gh-signed-commit"), "");
  assert.equal(
    await git(work, "rev-parse", "HEAD"),
    await git(remote, "rev-parse", "refs/heads/feat"),
  );
  assert.equal(
    await git(work, "rev-parse", "refs/remotes/origin/feat"),
    await git(remote, "rev-parse", "refs/heads/feat"),
  );
  assert.equal(await readFile(join(work, "untracked.txt"), "utf8"), "keep me\n");
  assert.equal(await readFile(join(work, "a.txt"), "utf8"), "dirty unstaged\n");
});

test("force-pushes a rebased branch with --force-with-lease and rejects stale leases or unforced non-ff", async (t) => {
  const { remote, seed, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "feat.txt"), "v1\n");
  await git(work, "add", "feat.txt");
  await git(work, "commit", "-m", "feat v1");
  assert.equal((await runPush(["push", "-u", "origin", "feat"])).exitCode, 0);
  const oldRemote = await git(remote, "rev-parse", "refs/heads/feat");

  await writeFile(join(seed, "main2.txt"), "upstream\n");
  await git(seed, "add", "main2.txt");
  await git(seed, "commit", "-m", "upstream main");
  await git(seed, "push", "origin", "main");
  const newMain = await git(remote, "rev-parse", "refs/heads/main");

  await git(work, "fetch", "origin", "main");
  await git(work, "rebase", "origin/main");

  const rejectedNonFf = await runPush(["push", "origin", "feat"]);
  assert.equal(rejectedNonFf.exitCode, 1);
  assert.match(rejectedNonFf.stderr, /non-fast-forward/u);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feat"), oldRemote);

  const rejectedStale = await runPush([
    "push",
    "origin",
    "--force-with-lease=refs/heads/feat:" + "a".repeat(40),
    "refs/heads/feat:refs/heads/feat",
  ]);
  assert.equal(rejectedStale.exitCode, 1);
  assert.match(rejectedStale.stderr, /stale info/u);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feat"), oldRemote);

  const forced = await runPush(["push", "--force-with-lease", "origin", "feat"]);
  assert.equal(forced.exitCode, 0, forced.stderr);
  const newRemote = await git(remote, "rev-parse", "refs/heads/feat");
  assert.notEqual(newRemote, oldRemote);
  assert.equal(await git(remote, "rev-parse", `${newRemote}^1`), newMain);
  assert.equal(await git(work, "rev-parse", "feat"), newRemote);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/gh-signed-commit"), "");
});

test("supports gh stack push fallback on push options and atomically publishes and rebases a 3-branch stack", async (t) => {
  const { remote, seed, work, runShim, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "b1");
  await writeFile(join(work, "one.txt"), "1\n");
  await git(work, "add", "one.txt");
  await git(work, "commit", "-m", "layer 1");

  await git(work, "checkout", "-b", "b2");
  await writeFile(join(work, "two.txt"), "2\n");
  await git(work, "add", "two.txt");
  await git(work, "commit", "-m", "layer 2");

  await git(work, "checkout", "-b", "b3");
  await writeFile(join(work, "three.txt"), "3\n");
  await git(work, "add", "three.txt");
  await git(work, "commit", "-m", "layer 3");

  const withPushOpt = await runShim([
    "-c",
    "push.pushOption=pull.stacked",
    "push",
    "origin",
    "--force-with-lease=refs/heads/b1:",
    "--force-with-lease=refs/heads/b2:",
    "--force-with-lease=refs/heads/b3:",
    "--atomic",
    "refs/heads/b1:refs/heads/b1",
    "refs/heads/b2:refs/heads/b2",
    "refs/heads/b3:refs/heads/b3",
  ]);
  assert.equal(withPushOpt.exitCode, 1);
  assert.match(withPushOpt.stderr, /does not support push options/u);

  const initialPush = await runShim([
    "push",
    "origin",
    "--force-with-lease=refs/heads/b1:",
    "--force-with-lease=refs/heads/b2:",
    "--force-with-lease=refs/heads/b3:",
    "--atomic",
    "refs/heads/b1:refs/heads/b1",
    "refs/heads/b2:refs/heads/b2",
    "refs/heads/b3:refs/heads/b3",
  ]);
  assert.equal(initialPush.exitCode, 0, initialPush.stderr);

  const b1 = await git(remote, "rev-parse", "refs/heads/b1");
  const b2 = await git(remote, "rev-parse", "refs/heads/b2");
  const b3 = await git(remote, "rev-parse", "refs/heads/b3");
  assert.equal(await git(remote, "rev-parse", `${b2}^1`), b1);
  assert.equal(await git(remote, "rev-parse", `${b3}^1`), b2);
  assert.equal(await git(work, "rev-parse", "b1"), b1);
  assert.equal(await git(work, "rev-parse", "b2"), b2);
  assert.equal(await git(work, "rev-parse", "b3"), b3);
  assert.equal(await git(work, "symbolic-ref", "--short", "HEAD"), "b3");

  await writeFile(join(seed, "upstream.txt"), "u\n");
  await git(seed, "add", "upstream.txt");
  await git(seed, "commit", "-m", "main advance");
  await git(seed, "push", "origin", "main");
  const advancedMain = await git(remote, "rev-parse", "refs/heads/main");

  await git(work, "fetch", "origin", "main");
  await git(work, "checkout", "b1");
  await git(work, "rebase", "origin/main");
  await git(work, "checkout", "b2");
  await git(work, "rebase", "--onto", "b1", b1, "b2");
  await git(work, "checkout", "b3");
  await git(work, "rebase", "--onto", "b2", b2, "b3");

  await clearLog();
  const rebasedPush = await runShim([
    "push",
    "origin",
    `--force-with-lease=refs/heads/b1:${b1}`,
    `--force-with-lease=refs/heads/b2:${b2}`,
    `--force-with-lease=refs/heads/b3:${b3}`,
    "--atomic",
    "refs/heads/b1:refs/heads/b1",
    "refs/heads/b2:refs/heads/b2",
    "refs/heads/b3:refs/heads/b3",
  ]);
  assert.equal(rebasedPush.exitCode, 0, rebasedPush.stderr);

  const nb1 = await git(remote, "rev-parse", "refs/heads/b1");
  const nb2 = await git(remote, "rev-parse", "refs/heads/b2");
  const nb3 = await git(remote, "rev-parse", "refs/heads/b3");
  assert.equal(await git(remote, "rev-parse", `${nb1}^1`), advancedMain);
  assert.equal(await git(remote, "rev-parse", `${nb2}^1`), nb1);
  assert.equal(await git(remote, "rev-parse", `${nb3}^1`), nb2);
  assert.equal(await git(work, "rev-parse", "b1"), nb1);
  assert.equal(await git(work, "rev-parse", "b2"), nb2);
  assert.equal(await git(work, "rev-parse", "b3"), nb3);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/gh-signed-commit"), "");

  const log = await requests();
  const createCommits = log.filter(
    (entry) =>
      entry.pathname === "/graphql" &&
      String((entry.body as { query?: string })?.query).includes("CreateCommitOnBranch"),
  );
  const updateRefs = log.filter(
    (entry) =>
      entry.pathname === "/graphql" &&
      String((entry.body as { query?: string })?.query).includes("UpdateRefs"),
  );
  const inspectCommits = log.filter(
    (entry) =>
      entry.pathname === "/graphql" &&
      String((entry.body as { query?: string })?.query).includes("InspectCommits"),
  );
  assert.equal(inspectCommits.length, 0);
  assert.equal(createCommits.length, 3);
  assert.equal(updateRefs.length, 1);
});

test("reuses shared commits when pushing diverging sibling branches together", async (t) => {
  const { remote, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "base-feat");
  await writeFile(join(work, "shared.txt"), "shared\n");
  await git(work, "add", "shared.txt");
  await git(work, "commit", "-m", "shared base");

  await git(work, "checkout", "-b", "branch-a");
  await writeFile(join(work, "a.txt"), "a\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "-m", "branch a");

  await git(work, "checkout", "base-feat");
  await git(work, "checkout", "-b", "branch-b");
  await writeFile(join(work, "b.txt"), "b\n");
  await git(work, "add", "b.txt");
  await git(work, "commit", "-m", "branch b");

  await clearLog();
  const result = await runPush(["push", "origin", "branch-a", "branch-b"]);
  assert.equal(result.exitCode, 0, result.stderr);

  const ra = await git(remote, "rev-parse", "refs/heads/branch-a");
  const rb = await git(remote, "rev-parse", "refs/heads/branch-b");
  assert.equal(
    await git(remote, "rev-parse", `${ra}^1`),
    await git(remote, "rev-parse", `${rb}^1`),
  );

  const createCommits = (await requests()).filter(
    (entry) =>
      entry.pathname === "/graphql" &&
      String((entry.body as { query?: string })?.query).includes("CreateCommitOnBranch"),
  );
  assert.equal(createCommits.length, 3);
});

test("force-pushes a reset backward to an existing commit without creating a temporary branch", async (t) => {
  const { remote, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "a.txt"), "1\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "-m", "one");
  await writeFile(join(work, "b.txt"), "2\n");
  await git(work, "add", "b.txt");
  await git(work, "commit", "-m", "two");
  assert.equal((await runPush(["push", "origin", "feat"])).exitCode, 0);

  const firstCommit = await git(remote, "rev-parse", "refs/heads/feat^1");
  await git(work, "reset", "--hard", "HEAD~1");

  await clearLog();
  const resetPush = await runPush(["push", "--force-with-lease", "origin", "feat"]);
  assert.equal(resetPush.exitCode, 0, resetPush.stderr);
  assert.equal(await git(remote, "rev-parse", "refs/heads/feat"), firstCommit);
  assert.equal((await requests()).filter((r) => r.pathname.endsWith("/git/refs")).length, 0);
});

test("publishes local 2-parent merge commits including conflict resolutions", async (t) => {
  const { remote, seed, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "base.txt"), "feat side\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "-m", "feat edit");
  assert.equal((await runPush(["push", "origin", "feat"])).exitCode, 0);

  await writeFile(join(seed, "base.txt"), "main side\n");
  await git(seed, "add", "base.txt");
  await git(seed, "commit", "-m", "main edit");
  await git(seed, "push", "origin", "main");

  await git(work, "fetch", "origin", "main");
  let conflicted = false;
  try {
    await git(work, "merge", "origin/main");
  } catch {
    conflicted = true;
  }
  assert.equal(conflicted, true);
  await writeFile(join(work, "base.txt"), "resolved both\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "-m", "Merge origin/main into feat");

  const expectedTree = await git(work, "rev-parse", "HEAD^{tree}");
  const pushed = await runPush(["push", "origin", "feat"]);
  assert.equal(pushed.exitCode, 0, pushed.stderr);

  const remoteTip = await git(remote, "rev-parse", "refs/heads/feat");
  assert.equal(await git(remote, "rev-parse", `${remoteTip}^{tree}`), expectedTree);
  assert.equal(await git(work, "rev-parse", "feat"), remoteTip);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/gh-signed-commit"), "");
});

test("appends co-author trailer cleanly into trailer block and warns on Signed-off-by mismatch", async (t) => {
  const { remote, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "a.txt"), "hello\n");
  await git(work, "add", "a.txt");
  await git(
    work,
    "commit",
    "-m",
    "feat: sign off\n\nSigned-off-by: Wrong User <wrong@example.test>",
  );

  const result = await runPush(["push", "origin", "feat"], {
    EVE_GIT_CO_AUTHOR_TRAILER: "Co-authored-by: Bot <bot@example.test>",
    FAKE_COMMIT_AUTHOR_NAME: "Real Author",
    FAKE_COMMIT_AUTHOR_EMAIL: "real@example.test",
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stderr, /sign-off mismatch/u);
  assert.match(result.stderr, /Signed-off-by: Real Author <real@example\.test>/u);

  const message = await git(remote, "show", "-s", "--format=%B", "refs/heads/feat");
  assert.equal(
    message.trim(),
    [
      "feat: sign off",
      "",
      "Signed-off-by: Wrong User <wrong@example.test>",
      "Co-authored-by: Bot <bot@example.test>",
    ].join("\n"),
  );
});

test("rejects new executable files and symlinks before touching any remote ref", async (t) => {
  const { remote, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "exec-branch");
  await writeFile(join(work, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  await git(work, "add", "run.sh");
  await git(work, "commit", "-m", "add executable");

  await clearLog();
  const execRes = await runPush(["push", "origin", "exec-branch"]);
  assert.equal(execRes.exitCode, 1);
  assert.match(execRes.stderr, /mode 000000 -> 100755/u);
  assert.equal(
    (await requests()).filter((r) => r.method === "POST" && r.pathname.endsWith("/git/refs"))
      .length,
    0,
  );

  await git(work, "checkout", "-b", "sym-branch", "main");
  await symlink("base.txt", join(work, "link.txt"));
  await git(work, "add", "link.txt");
  await git(work, "commit", "-m", "add symlink");

  await clearLog();
  const symRes = await runPush(["push", "origin", "sym-branch"]);
  assert.equal(symRes.exitCode, 1);
  assert.match(symRes.stderr, /mode 000000 -> 120000/u);
  assert.equal(
    (await requests()).filter((r) => r.method === "POST" && r.pathname.endsWith("/git/refs"))
      .length,
    0,
  );
  assert.equal(await git(remote, "for-each-ref", "refs/heads/exec-branch"), "");
});

test("passes branch deletes, tag pushes, and non-push git commands straight through to real git", async (t) => {
  const { remote, work, runShim } = await setupRepo(t);
  await git(work, "checkout", "-b", "temp-del");
  await writeFile(join(work, "x.txt"), "x\n");
  await git(work, "add", "x.txt");
  await git(work, "commit", "-m", "temp");
  assert.equal((await runShim(["push", "origin", "temp-del"])).exitCode, 0);
  assert.notEqual(await git(remote, "for-each-ref", "refs/heads/temp-del"), "");

  const status = await runShim(["status", "--short"]);
  assert.equal(status.exitCode, 0);

  await git(work, "-c", "tag.gpgsign=false", "tag", "v1.0.0");
  const tagPush = await runShim(["push", "origin", "v1.0.0"]);
  assert.equal(tagPush.exitCode, 0, tagPush.stderr);
  assert.notEqual(await git(remote, "for-each-ref", "refs/tags/v1.0.0"), "");

  const delPush = await runShim(["push", "origin", "--delete", "temp-del"]);
  assert.equal(delPush.exitCode, 0, delPush.stderr);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/temp-del"), "");
});

test("rejects mismatched EVE_GIT_EXPECTED_REPOSITORY and supports --dry-run and shallow clones", async (t) => {
  const { remote, work, runPush, requests, clearLog } = await setupRepo(t, { shallow: true });
  await git(work, "checkout", "-b", "shallow-feat");
  await writeFile(join(work, "s.txt"), "shallow\n");
  await git(work, "add", "s.txt");
  await git(work, "commit", "-m", "shallow commit");

  await clearLog();
  const mismatch = await runPush(["push", "origin", "shallow-feat"], {
    EVE_GIT_EXPECTED_REPOSITORY: "other/repo",
  });
  assert.equal(mismatch.exitCode, 1);
  assert.match(mismatch.stderr, /declared repository other\/repo/u);
  assert.equal((await requests()).length, 0);

  const dry = await runPush(["push", "--dry-run", "origin", "shallow-feat"]);
  assert.equal(dry.exitCode, 0, dry.stderr);
  assert.match(dry.stderr, /dry run/u);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/shallow-feat"), "");

  const real = await runPush(["push", "origin", "shallow-feat"]);
  assert.equal(real.exitCode, 0, real.stderr);
  assert.equal(await git(work, "rev-parse", "--is-shallow-repository"), "true");
  assert.equal(
    await git(work, "rev-parse", "shallow-feat"),
    await git(remote, "rev-parse", "refs/heads/shallow-feat"),
  );
});

test("preserves verified prefix commits when pushing one unsigned commit on top of them", async (t) => {
  const { remote, seed, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "a.txt"), "a\n");
  await git(work, "add", "a.txt");
  await git(work, "commit", "-m", "commit A");
  assert.equal((await runPush(["push", "-u", "origin", "feat"])).exitCode, 0);

  await git(seed, "fetch", "origin", "feat");
  await git(seed, "checkout", "-b", "verified-b", "FETCH_HEAD");
  await writeFile(join(seed, "b.txt"), "verified b\n");
  await git(seed, "add", "b.txt");
  await git(seed, "commit", "-m", "verified B");
  const rawCommitB = await git(seed, "cat-file", "commit", "HEAD");
  const signedCommitBRaw = rawCommitB.replace(
    "\n\n",
    "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\n",
  );
  const signedCommitB = (
    await new Promise<string>((resolve, reject) => {
      const child = execFile("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
        cwd: seed,
        env: ENV,
      });
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(out.trim()) : reject(new Error(`hash-object exited ${code}`)),
      );
      child.stdin?.end(signedCommitBRaw);
    })
  ).trim();
  await git(seed, "reset", "--hard", signedCommitB);
  await git(seed, "push", "origin", "verified-b");
  const commitB = await git(remote, "rev-parse", "refs/heads/verified-b");
  assert.equal(commitB, signedCommitB);

  await git(work, "fetch", "origin", "verified-b");
  await git(work, "merge", "--ff-only", "FETCH_HEAD");
  await writeFile(join(work, "c.txt"), "unsigned c\n");
  await git(work, "add", "c.txt");
  await git(work, "commit", "-m", "unsigned C");
  const expectedTree = await git(work, "rev-parse", "HEAD^{tree}");

  const pushed = await runPush(["push", "origin", "feat"]);
  assert.equal(pushed.exitCode, 0, pushed.stderr);

  const remoteTip = await git(remote, "rev-parse", "refs/heads/feat");
  assert.equal(await git(remote, "rev-parse", `${remoteTip}^1`), commitB);
  assert.equal(await git(remote, "rev-parse", `${remoteTip}^{tree}`), expectedTree);
  assert.equal(await git(remote, "show", `${remoteTip}:b.txt`), "verified b");
  assert.equal(await git(remote, "show", `${remoteTip}:c.txt`), "unsigned c");
});

test("honors non-GitHub pushurl, distinct GitHub pushurl, remote.<name>.push, and renamed destination sync", async (t) => {
  const { dir, remote, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "local-name");
  await writeFile(join(work, "r.txt"), "v1\n");
  await git(work, "add", "r.txt");
  await git(work, "commit", "-m", "renamed v1");

  const firstRenamed = await runPush(["push", "origin", "local-name:remote-name"]);
  assert.equal(firstRenamed.exitCode, 0, firstRenamed.stderr);
  assert.equal(
    await git(work, "rev-parse", "refs/heads/local-name"),
    await git(remote, "rev-parse", "refs/heads/remote-name"),
  );

  await writeFile(join(work, "r.txt"), "v2\n");
  await git(work, "add", "r.txt");
  await git(work, "commit", "-m", "renamed v2");
  const secondRenamed = await runPush(["push", "origin", "local-name:remote-name"]);
  assert.equal(secondRenamed.exitCode, 0, secondRenamed.stderr);
  assert.equal(
    await git(work, "rev-parse", "refs/heads/local-name"),
    await git(remote, "rev-parse", "refs/heads/remote-name"),
  );

  await git(
    work,
    "config",
    "remote.origin.push",
    "refs/heads/local-name:refs/heads/configured-dst",
  );
  const configuredPush = await runPush(["push"]);
  assert.equal(configuredPush.exitCode, 0, configuredPush.stderr);
  assert.equal(
    await git(remote, "rev-parse", "refs/heads/configured-dst"),
    await git(work, "rev-parse", "refs/heads/local-name"),
  );
  await git(work, "config", "--unset-all", "remote.origin.push");

  const otherBare = join(dir, "other.git");
  await git(dir, "init", "--bare", otherBare);
  await git(work, "remote", "set-url", "--push", "origin", otherBare);
  await clearLog();
  const nonGitHubPush = await runPush(["push", "origin", "local-name"]);
  assert.equal(nonGitHubPush.exitCode, 0, nonGitHubPush.stderr);
  assert.equal((await requests()).length, 0);
  assert.notEqual(await git(otherBare, "for-each-ref", "refs/heads/local-name"), "");

  const upstreamBare = join(dir, "upstream.git");
  await git(dir, "init", "--bare", upstreamBare);
  await git(work, "remote", "set-url", "origin", "https://github.com/upstream/repo.git");
  await git(
    work,
    "config",
    `url.${upstreamBare}.insteadOf`,
    "https://github.com/upstream/repo.git",
  );
  await git(work, "remote", "set-url", "--push", "origin", "https://github.com/owner/repo.git");
  await writeFile(join(work, "r.txt"), "v3\n");
  await git(work, "add", "r.txt");
  await git(work, "commit", "-m", "distinct pushurl");
  const distinctPush = await runPush(["push", "origin", "local-name:distinct-dst"]);
  assert.equal(distinctPush.exitCode, 0, distinctPush.stderr);
  assert.equal(
    await git(remote, "rev-parse", "refs/heads/distinct-dst"),
    await git(work, "rev-parse", "refs/heads/local-name"),
  );
});

test("never replays known remote tips or force-pushes unforced multi-branch stacks with stale tracking refs", async (t) => {
  const { remote, seed, work, runPush, requests, clearLog } = await setupRepo(t);
  await git(work, "checkout", "-b", "b1");
  await writeFile(join(work, "b1.txt"), "v1\n");
  await git(work, "add", "b1.txt");
  await git(work, "commit", "-m", "b1 v1");
  assert.equal((await runPush(["push", "-u", "origin", "b1"])).exitCode, 0);
  const staleB1 = await git(work, "rev-parse", "b1");

  await git(seed, "fetch", "origin", "b1");
  await git(seed, "checkout", "-b", "b1", "FETCH_HEAD");
  await writeFile(join(seed, "b1.txt"), "v2\n");
  await git(seed, "add", "b1.txt");
  await git(seed, "commit", "-m", "b1 v2 on remote");
  await git(seed, "push", "origin", "b1");
  const remoteB1 = await git(remote, "rev-parse", "refs/heads/b1");

  await git(work, "fetch", "--no-tags", "--refmap=", "origin", "refs/heads/b1");
  await git(work, "merge", "--ff-only", "FETCH_HEAD");
  assert.equal(await git(work, "rev-parse", "refs/remotes/origin/b1"), staleB1);

  await writeFile(join(work, "b1-next.txt"), "v3\n");
  await git(work, "add", "b1-next.txt");
  await git(work, "commit", "-m", "b1 v3");

  await git(work, "checkout", "-b", "b2");
  await writeFile(join(work, "b2.txt"), "layer 2\n");
  await git(work, "add", "b2.txt");
  await git(work, "commit", "-m", "b2 commit");

  await clearLog();
  const pushed = await runPush(["push", "origin", "b1", "b2"]);
  assert.equal(pushed.exitCode, 0, pushed.stderr);

  const newB1 = await git(remote, "rev-parse", "refs/heads/b1");
  const newB2 = await git(remote, "rev-parse", "refs/heads/b2");
  assert.equal(await git(remote, "rev-parse", `${newB1}^1`), remoteB1);
  assert.equal(await git(remote, "rev-parse", `${newB2}^1`), newB1);

  const updateRefsReq = (await requests()).find(
    (entry) =>
      entry.pathname === "/graphql" &&
      String((entry.body as { query?: string })?.query).includes("UpdateRefs"),
  );
  assert.ok(updateRefsReq);
  const updates = (
    updateRefsReq.body as { variables: { input: { refUpdates: { force: boolean }[] } } }
  ).variables.input.refUpdates;
  assert.ok(updates.every((update) => update.force === false));
});

test("supports raw GitHub URLs, userinfo URLs, combined short flags, @ refspec, push.default checks, and force-if-includes ancestry", async (t) => {
  const { dir, remote, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "feat");
  await writeFile(join(work, "x.txt"), "v1\n");
  await git(work, "add", "x.txt");
  await git(work, "commit", "-m", "v1");

  const rawUrl = "https://x-access-token@github.com/owner/repo.git";
  await git(work, "config", "--add", `url.${remote}.insteadOf`, rawUrl);
  const rawPush = await runPush(["push", rawUrl, "@:feat"]);
  assert.equal(rawPush.exitCode, 0, rawPush.stderr);
  assert.equal(
    await git(work, "rev-parse", "feat"),
    await git(remote, "rev-parse", "refs/heads/feat"),
  );

  await git(work, "config", "push.default", "nothing");
  const nothingPush = await runPush(["push"]);
  assert.equal(nothingPush.exitCode, 1);
  assert.match(nothingPush.stderr, /push\.default is set to 'nothing'/u);

  await git(work, "config", "push.default", "simple");
  await git(work, "config", "branch.feat.remote", "origin");
  await git(work, "config", "branch.feat.merge", "refs/heads/different-name");
  const simpleMismatch = await runPush(["push"]);
  assert.equal(simpleMismatch.exitCode, 1);
  assert.match(simpleMismatch.stderr, /does not match the name of your current branch/u);
  await git(work, "config", "branch.feat.merge", "refs/heads/feat");

  await git(work, "fetch", "origin", "feat");
  await writeFile(join(work, "x.txt"), "v2\n");
  await git(work, "add", "x.txt");
  await git(work, "commit", "-m", "v2");
  await git(work, "commit", "--amend", "-m", "v2 amended");

  const dryShort = await runPush(["push", "-fn", "origin", "feat"]);
  assert.equal(dryShort.exitCode, 0, dryShort.stderr);
  assert.match(dryShort.stderr, /dry run/u);

  const ifIncludes = await runPush([
    "push",
    "--force-with-lease",
    "--force-if-includes",
    "origin",
    "feat",
  ]);
  assert.equal(ifIncludes.exitCode, 0, ifIncludes.stderr);
  assert.equal(
    await git(work, "rev-parse", "feat"),
    await git(remote, "rev-parse", "refs/heads/feat"),
  );

  await writeFile(join(work, "x.txt"), "v3\n");
  await git(work, "add", "x.txt");
  await git(work, "commit", "-m", "v3");
  const combinedForceUpstream = await runPush(["push", "-fu", "origin", "feat"]);
  assert.equal(combinedForceUpstream.exitCode, 0, combinedForceUpstream.stderr);

  const subdirRun = await runPush(["-C", work, "push", "origin", "feat"], {}, dir);
  assert.equal(subdirRun.exitCode, 0, subdirRun.stderr);
});

test("cleans up temp index under -C <subdir> and strips GH_TOKEN from git subprocesses", async (t) => {
  const { dir, seed, work, runPush } = await setupRepo(t);
  await git(work, "checkout", "-b", "merge-c");
  await writeFile(join(work, "base.txt"), "feat side\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "-m", "feat side");
  assert.equal((await runPush(["-C", work, "push", "origin", "merge-c"], {}, dir)).exitCode, 0);

  await writeFile(join(seed, "base.txt"), "main side\n");
  await git(seed, "add", "base.txt");
  await git(seed, "commit", "-m", "main side");
  await git(seed, "push", "origin", "main");

  await git(work, "fetch", "origin", "main");
  try {
    await git(work, "merge", "origin/main");
  } catch {
    await writeFile(join(work, "base.txt"), "both\n");
    await git(work, "add", "base.txt");
    await git(work, "commit", "-m", "Merge origin/main");
  }

  const pushed = await runPush(["-C", work, "push", "origin", "merge-c"], {}, dir);
  assert.equal(pushed.exitCode, 0, pushed.stderr);

  const { readdir } = await import("node:fs/promises");
  const gitDirEntries = await readdir(join(work, ".git"));
  assert.equal(
    gitDirEntries.filter((entry) => entry.startsWith("gh-signed-push-index-")).length,
    0,
  );

  const probe = join(dir, "gh-token-probe.txt");
  await runPush(
    ["-C", work, "-c", `alias.envprobe=!printf '%s' "$GH_TOKEN" > ${probe}`, "envprobe"],
    {},
    dir,
  );
  assert.equal(await readFile(probe, "utf8"), "");
});

test("rejects --tags with branch refspecs and matching ':' refspec without unsigned passthrough", async (t) => {
  const { remote, work, runPush, runShim, dir } = await setupRepo(t);
  await git(work, "checkout", "-b", "blocked");
  await writeFile(join(work, "z.txt"), "z\n");
  await git(work, "add", "z.txt");
  await git(work, "commit", "-m", "blocked commit");

  const mixedTags = await runPush(["push", "--tags", "origin", "blocked"]);
  assert.equal(mixedTags.exitCode, 1);
  assert.match(mixedTags.stderr, /cannot mix --tags with branch refspecs/u);
  assert.equal(await git(remote, "for-each-ref", "refs/heads/blocked"), "");

  const matchingRefspec = await runPush(["push", "origin", ":"]);
  assert.equal(matchingRefspec.exitCode, 1);
  assert.match(matchingRefspec.stderr, /invalid refspec/u);

  const forcedMatching = await runPush(["push", "origin", "+:"]);
  assert.equal(forcedMatching.exitCode, 1);
  assert.match(forcedMatching.stderr, /invalid refspec/u);

  const trailingSlashShim = await runShim(["status", "--short"], {
    PATH: `${join(dir, "bin", "git-signed")}/:${process.env.PATH ?? "/usr/bin:/bin"}`,
  });
  assert.equal(trailingSlashShim.exitCode, 0, trailingSlashShim.stderr);
});
