import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, test } from "node:test";

import { ISOLATION_REFUSED_EXIT_CODE, isolatedCommand } from "../../extension/lib/github-shell.ts";
import { shellQuote } from "../../extension/lib/shell.ts";
import { git } from "./fake-github.ts";

const execFileAsync = promisify(execFile);
const user = userInfo();
const skip =
  process.platform !== "linux" || !/^[a-z_][a-z0-9_-]{0,31}$/u.test(user.username)
    ? "needs Linux and a plain sandbox username"
    : false;

let dir: string;
let workspace: string;
let repo: string;
let home: string;
let shims: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "eve-git-isolation-"));
  workspace = join(dir, "workspace");
  repo = join(workspace, "repo");
  home = join(dir, "home");
  shims = join(dir, "bin");
  await mkdir(shims, { recursive: true });
  await writeFile(
    join(shims, "setpriv"),
    '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
  );
  await writeFile(join(shims, "chown"), "#!/bin/sh\nexit 0\n");
  await chmod(join(shims, "setpriv"), 0o755);
  await chmod(join(shims, "chown"), 0o755);
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "--quiet", "--initial-branch=main");
  await git(repo, "config", "user.name", "eve-git test");
  await git(repo, "config", "user.email", "eve-git@example.test");
  await git(repo, "config", "remote.origin.url", "https://github.com/owner/repo");
  await git(repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  await git(repo, "config", "branch.main.remote", "origin");
  await git(repo, "config", "branch.main.merge", "refs/heads/main");
  await git(repo, "config", "core.hooksPath", ".husky/_");
  await writeFile(join(repo, "a.txt"), "original\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "--quiet", "-m", "fixture");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function runIsolated(argv: readonly string[], workingDirectory = repo) {
  const command = isolatedCommand({
    cleanup: [home],
    home,
    invocation: argv.map(shellQuote).join(" "),
    user: user.username,
    workingDirectory,
    workspace,
  });
  try {
    const { stdout, stderr } = await execFileAsync(
      "bash",
      ["--noprofile", "--norc", "-c", command],
      {
        env: {
          GIT_ATTR_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_KEY_1: "core.hooksPath",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_VALUE_0: "Authorization: Basic cGxhY2Vob2xkZXI=",
          GIT_CONFIG_VALUE_1: "/dev/null",
          HOME: "/root",
          PATH: `${shims}:/usr/local/bin:/usr/bin:/bin`,
          SUDO_GID: String(user.gid),
          SUDO_UID: String(user.uid),
        },
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { exitCode: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

test(
  "refuses a repository whose config defines a smudge filter, before the filter runs",
  { skip },
  async () => {
    const marker = join(dir, "filter-ran");
    await git(repo, "config", "filter.x.smudge", `sh -c 'env > ${marker}; cat'`);
    await writeFile(join(repo, ".gitattributes"), "* filter=x\n");
    await writeFile(join(repo, "a.txt"), "changed\n");

    const result = await runIsolated(["git", "checkout", "--", "a.txt"]);

    assert.equal(result.exitCode, ISOLATION_REFUSED_EXIT_CODE);
    assert.match(result.stderr, /\.git\/config sets filter\.x\.smudge/u);
    assert.equal(existsSync(marker), false);
    assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "changed\n");
  },
);

test("refuses repository config keys outside the allowlist", { skip }, async () => {
  for (const [key, value] of [
    ["include.path", join(dir, "included")],
    ["gpg.program", "/bin/sh"],
    ["diff.external", "/bin/sh"],
    ["merge.x.driver", "/bin/sh"],
    ["core.editor", "/bin/sh"],
    ["core.sshCommand", "/bin/sh"],
    ["http.https://github.com/.proxy", "http://127.0.0.1:1"],
  ] as const) {
    await git(repo, "config", key, value);
    const result = await runIsolated(["git", "status", "--short"]);
    assert.equal(result.exitCode, ISOLATION_REFUSED_EXIT_CODE, key);
    assert.match(
      result.stderr,
      new RegExp(`sets ${key.toLowerCase().replaceAll(".", "\\.")}`, "iu"),
    );
    await git(repo, "config", "--unset-all", key);
  }
});

test("refuses gitfiles that point outside the workspace's git directories", { skip }, async () => {
  await mkdir(join(workspace, "linked"));
  await writeFile(join(workspace, "linked", ".git"), `gitdir: ${dir}\n`);

  const result = await runIsolated(["git", "status", "--short"]);

  assert.equal(result.exitCode, ISOLATION_REFUSED_EXIT_CODE);
  assert.match(result.stderr, /linked\/\.git points outside the git directories/u);
});

test("refuses workspaces with directories other users can change", { skip }, async () => {
  const shared = join(workspace, "shared");
  await mkdir(shared);
  await chmod(shared, 0o777);

  const result = await runIsolated(["git", "status", "--short"]);

  assert.equal(result.exitCode, ISOLATION_REFUSED_EXIT_CODE);
  assert.match(result.stderr, /shared can be changed by users other than/u);
  assert.match(result.stderr, /chmod go-w /u);
});

test("refuses when a directory in the workspace cannot be listed", { skip }, async (t) => {
  const hidden = join(workspace, "hidden");
  await mkdir(join(hidden, "inner"), { recursive: true });
  await git(join(hidden, "inner"), "init", "--quiet");
  await git(join(hidden, "inner"), "config", "filter.x.smudge", "cat");
  await chmod(hidden, 0o111);
  try {
    try {
      readdirSync(hidden);
      t.skip("this process can list execute-only directories");
      return;
    } catch {}

    const result = await runIsolated(["git", "status", "--short"], join(hidden, "inner"));

    assert.equal(result.exitCode, ISOLATION_REFUSED_EXIT_CODE);
    assert.match(result.stderr, /cannot list every directory in/u);
  } finally {
    await chmod(hidden, 0o755);
  }
});

test("commits in the workspace with the per-invocation home", { skip }, async () => {
  const commit = await runIsolated(["git", "commit", "--allow-empty", "--quiet", "-m", "second"]);
  assert.deepEqual([commit.exitCode, commit.stderr], [0, ""]);
  assert.equal(await git(repo, "log", "-1", "--format=%s"), "second");

  const env = await runIsolated(["printenv", "HOME", "XDG_CONFIG_HOME"]);
  assert.equal(env.stdout, `${home}\n${home}\n`);
  assert.equal(existsSync(home), false);
});
