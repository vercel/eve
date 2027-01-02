import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { GH_SIGNED_COMMIT_SOURCE } from "../../extension/lib/tooling.ts";
import { installCodeTooling } from "../../extension/lib/sandbox.ts";

const execFileAsync = promisify(execFile);

test("embedded signed commit source parses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-code-tooling-"));
  try {
    const path = join(dir, "gh-signed-commit.cjs");
    await writeFile(path, GH_SIGNED_COMMIT_SOURCE);
    await execFileAsync(process.execPath, ["--check", path]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("tooling installer shell parses without executing an installation", async () => {
  for (const vercel of [false, true]) {
    await installCodeTooling(
      {
        resolvePath: (path) => `/workspace/quoted ' path/${path}`,
        async writeTextFile() {},
        async run({ command }) {
          await execFileAsync("sh", ["-n", "-c", command]);
          await execFileAsync("bash", ["-n", "-c", command]);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      { vercel },
    );
  }
});

test("tooling installer downloads pinned gh tarball when missing or below 2.82.1 and skips when current", async () => {
  const [upgraded, fresh, exactMin, threeDigitMinor, boundaryOutdated, prerelease, badChecksum] =
    await Promise.all([
      runInstallerScenario({
        initialGhVersion: "gh version 2.46.0 (2025-12-13 Ubuntu 2.46.0-4)",
        shell: "sh",
        uid: 1000,
      }),
      runInstallerScenario({
        initialGhVersion: null,
        shell: "bash",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.82.1 (2025-10-22)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.100.0 (2026-10-01)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.82.0 (2025-10-20)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.82.1-rc.1 (2025-10-21)",
      }),
      runInstallerScenario({
        initialGhVersion: null,
        verifyRealSha256: true,
      }),
    ]);

  assert.equal(upgraded.error, null);
  assert.equal(upgraded.downloaded, true);
  assert.equal(upgraded.installedGhVersion, "gh version 2.106.0 (2026-04-01)");

  assert.equal(fresh.error, null);
  assert.equal(fresh.downloaded, true);
  assert.equal(fresh.installedGhVersion, "gh version 2.106.0 (2026-04-01)");

  assert.equal(exactMin.error, null);
  assert.equal(exactMin.downloaded, false);
  assert.equal(exactMin.installedGhVersion, "gh version 2.82.1 (2025-10-22)");

  assert.equal(threeDigitMinor.error, null);
  assert.equal(threeDigitMinor.downloaded, false);
  assert.equal(threeDigitMinor.installedGhVersion, "gh version 2.100.0 (2026-10-01)");

  assert.equal(boundaryOutdated.error, null);
  assert.equal(boundaryOutdated.downloaded, true);
  assert.equal(boundaryOutdated.installedGhVersion, "gh version 2.106.0 (2026-04-01)");

  assert.equal(prerelease.error, null);
  assert.equal(prerelease.downloaded, true);
  assert.equal(prerelease.installedGhVersion, "gh version 2.106.0 (2026-04-01)");

  assert.equal(badChecksum.downloaded, true);
  assert.match(badChecksum.error?.message ?? "", /computed checksum did NOT match/u);
  assert.equal(badChecksum.installedGhVersion, "");
});

test("signed commit missing-token error names the authenticated gh invocation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-code-signed-commit-auth-"));
  try {
    const script = join(dir, "gh-signed-commit.cjs");
    await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [script, "--repo", "owner/repo", "--branch", "test", "-m", "message"],
        { cwd: dir, env: { GH_TOKEN: "" } },
      ),
      (error: unknown) => {
        const { code, stderr } = error as { code: number; stderr: string };
        assert.equal(code, 1);
        assert.match(stderr, /configured authenticated gh tool/u);
        assert.match(
          stderr,
          /command "gh-signed-commit --repo owner\/name --branch branch -m headline"/u,
        );
        assert.match(stderr, /repository "owner\/name"/u);
        assert.match(stderr, /description.*workingDirectory/u);
        assert.match(stderr, /supplies the credential lease/u);
        assert.doesNotMatch(stderr, /login tool|gh auth login/u);
        return true;
      },
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("signed commit guards tracked work before remote access and never hard-resets", async () => {
  assertSignedCommitSourceOrder();
  const dir = await mkdtemp(join(tmpdir(), "eve-code-signed-commit-"));
  try {
    const script = join(dir, "gh-signed-commit.cjs");
    const tracked = join(dir, "tracked.txt");
    await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
    await execFileAsync("git", ["init", "--quiet"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "eve-code test"], { cwd: dir });
    await execFileAsync("git", ["config", "user.email", "eve-code@example.test"], { cwd: dir });
    await writeFile(tracked, "committed\n");
    await execFileAsync("git", ["add", "tracked.txt"], { cwd: dir });
    await execFileAsync("git", ["commit", "--quiet", "-m", "fixture"], { cwd: dir });
    await writeFile(tracked, "unstaged\n");

    await assert.rejects(
      execFileAsync(
        process.execPath,
        [script, "--repo", "owner/repo", "--branch", "test", "-m", "message"],
        { cwd: dir, env: { ...process.env, GH_TOKEN: "not-used" } },
      ),
      (error: unknown) => {
        const stderr = String((error as { stderr?: string }).stderr);
        return (
          stderr.includes("unstaged tracked changes would be unsafe") &&
          stderr.includes("preserve them and use a clean worktree") &&
          stderr.includes("stage only changes authorized for this commit") &&
          stderr.includes(
            "Do not stash, revert, or overwrite unrelated user changes without explicit authorization.",
          )
        );
      },
    );
    assert.equal(await readFile(tracked, "utf8"), "unstaged\n");
    assert.equal(
      (await execFileAsync("git", ["show", ":tracked.txt"], { cwd: dir })).stdout,
      "committed\n",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("signed commit advances HEAD without rewriting the worktree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eve-code-signed-commit-happy-"));
  const remote = join(dir, "remote.git");
  const worktree = join(dir, "worktree");
  try {
    await execFileAsync("git", ["init", "--quiet", "--bare", remote]);
    await execFileAsync("git", ["init", "--quiet", worktree]);
    await execFileAsync("git", ["config", "user.name", "eve-code test"], { cwd: worktree });
    await execFileAsync("git", ["config", "user.email", "eve-code@example.test"], {
      cwd: worktree,
    });
    await writeFile(join(worktree, "tracked.txt"), "before\n");
    await execFileAsync("git", ["add", "tracked.txt"], { cwd: worktree });
    await execFileAsync("git", ["commit", "--quiet", "-m", "fixture"], { cwd: worktree });
    await execFileAsync("git", ["branch", "-M", "test"], { cwd: worktree });
    await execFileAsync("git", ["remote", "add", "origin", remote], { cwd: worktree });
    await execFileAsync("git", ["push", "--quiet", "-u", "origin", "test"], { cwd: worktree });
    const { stdout: oldHeadOutput } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: worktree,
    });
    const oldHead = oldHeadOutput.trim();

    const after = "after\n".repeat(400_000);
    await writeFile(join(worktree, "tracked.txt"), after);
    await writeFile(join(worktree, "untracked.txt"), "preserved\n");
    await execFileAsync("git", ["add", "tracked.txt"], { cwd: worktree });
    const { stdout: treeOutput } = await execFileAsync("git", ["write-tree"], { cwd: worktree });
    const { stdout: newHeadOutput } = await execFileAsync(
      "git",
      ["commit-tree", treeOutput.trim(), "-p", oldHead, "-m", "signed fixture"],
      { cwd: worktree },
    );
    const newHead = newHeadOutput.trim();
    await execFileAsync(
      "git",
      ["push", "--quiet", "--force", "origin", `${newHead}:refs/heads/test`],
      {
        cwd: worktree,
      },
    );

    const script = join(dir, "gh-signed-commit.cjs");
    const preload = join(dir, "fetch.cjs");
    const commitRequest = join(dir, "commit-request.json");
    await writeFile(script, GH_SIGNED_COMMIT_SOURCE);
    await writeFile(
      preload,
      `globalThis.fetch = async (url, init) => {\n  if (String(url).endsWith("/graphql")) {\n    const payload = JSON.parse(init.body);\n    if (String(payload.query).includes("ResolveBranch")) {\n      return Response.json({ data: { repository: { branch: { target: { oid: process.env.OLD_HEAD } } } } });\n    }\n    require("node:fs").writeFileSync(process.env.COMMIT_REQUEST, init.body);\n    return Response.json({ data: { createCommitOnBranch: { commit: { oid: process.env.NEW_HEAD } } } });\n  }\n  return Response.json({ object: { sha: process.env.OLD_HEAD } });\n};\n`,
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      [script, "--repo", "owner/repo", "--branch", "test", "-m", "signed fixture"],
      {
        cwd: worktree,
        env: {
          ...process.env,
          COMMIT_REQUEST: commitRequest,
          GH_TOKEN: "not-used",
          NEW_HEAD: newHead,
          NODE_OPTIONS: `--require=${preload}`,
          OLD_HEAD: oldHead,
        },
      },
    );

    assert.equal(stdout.trim(), newHead);
    const { variables } = JSON.parse(await readFile(commitRequest, "utf8"));
    assert.equal(
      Buffer.from(variables.input.fileChanges.additions[0].contents, "base64").toString(),
      after,
    );
    assert.equal(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim(),
      newHead,
    );
    assert.equal(
      (await execFileAsync("git", ["status", "--short"], { cwd: worktree })).stdout,
      "?? untracked.txt\n",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

function assertSignedCommitSourceOrder() {
  const guard = GH_SIGNED_COMMIT_SOURCE.indexOf("ensureNoUnstagedTrackedChanges();");
  const firstRemoteRead = GH_SIGNED_COMMIT_SOURCE.indexOf(
    "await resolveBranchAndBase(options.branch, options.base)",
  );
  const graphql = GH_SIGNED_COMMIT_SOURCE.indexOf('fetch(api + "/graphql"');
  const fetch = GH_SIGNED_COMMIT_SOURCE.indexOf(
    'git("fetch", "--no-tags", "origin", "--", "refs/heads/" + options.branch)',
  );
  assert.ok(guard >= 0 && guard < firstRemoteRead && firstRemoteRead < graphql && graphql < fetch);
  assert.match(GH_SIGNED_COMMIT_SOURCE, /git\("reset", "--soft", "FETCH_HEAD"\)/u);
  assert.doesNotMatch(GH_SIGNED_COMMIT_SOURCE, /git\("reset", "--hard"/u);
}

async function runInstallerScenario(options: {
  readonly initialGhVersion: string | null;
  readonly shell?: "bash" | "sh";
  readonly uid?: number;
  readonly verifyRealSha256?: boolean;
}): Promise<{
  readonly downloaded: boolean;
  readonly error: Error | null;
  readonly installedGhVersion: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "eve-code-installer-"));
  const workspace = join(root, "workspace");
  const fakeBin = join(root, "bin");
  const usrBin = join(root, "usr", "bin");
  const usrLocalBin = join(root, "usr", "local", "bin");
  const tarballPath = join(root, "fixture-gh.tar.gz");
  const curlMarker = join(root, "curled");
  const uid = options.uid ?? 0;
  try {
    const pkgDir = join(root, "pkg", "gh_2.106.0_linux_amd64", "bin");
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(fakeBin, { recursive: true }),
      mkdir(usrBin, { recursive: true }),
      mkdir(usrLocalBin, { recursive: true }),
      mkdir(pkgDir, { recursive: true }),
    ]);

    await writeExecutable(
      join(pkgDir, "gh"),
      '#!/bin/sh\necho "gh version 2.106.0 (2026-04-01)"\n',
    );
    await execFileAsync("tar", [
      "-czf",
      tarballPath,
      "-C",
      join(root, "pkg"),
      "gh_2.106.0_linux_amd64",
    ]);

    await writeExecutable(join(fakeBin, "id"), `#!/bin/sh\necho ${uid}\n`);
    if (uid !== 0) {
      await writeExecutable(
        join(fakeBin, "sudo"),
        '#!/bin/sh\nif [ "$1" = "-n" ]; then shift; fi\nexec "$@"\n',
      );
    }
    await writeExecutable(join(fakeBin, "uname"), "#!/bin/sh\necho x86_64\n");
    await writeExecutable(
      join(fakeBin, "install"),
      `#!/bin/sh
set -e
dir=0; mode=
while [ $# -gt 0 ]; do
  case "$1" in -d) dir=1; shift ;; -m) mode="$2"; shift 2 ;; -o|-g) shift 2 ;; *) break ;; esac
done
if [ "$dir" = 1 ]; then mkdir -p "$@"; [ -z "$mode" ] || chmod "$mode" "$@"; else cp "$1" "$2"; [ -z "$mode" ] || chmod "$mode" "$2"; fi
`,
    );
    await writeExecutable(
      join(fakeBin, "curl"),
      `#!/bin/sh
set -e
out=; url=
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac
done
[ "$url" = "https://github.com/cli/cli/releases/download/v2.106.0/gh_2.106.0_linux_amd64.tar.gz" ] && [ -n "$out" ] || { echo "unexpected curl: $*" >&2; exit 1; }
cp ${JSON.stringify(tarballPath)} "$out"
printf ok > ${JSON.stringify(curlMarker)}
`,
    );
    if (!options.verifyRealSha256) {
      await writeExecutable(join(fakeBin, "sha256sum"), "#!/bin/sh\nexit 0\n");
    }
    if (options.initialGhVersion !== null) {
      await writeExecutable(
        join(usrBin, "gh"),
        `#!/bin/sh\necho ${JSON.stringify(options.initialGhVersion)}\n`,
      );
    }

    let caught: Error | null = null;
    try {
      await installCodeTooling({
        resolvePath: (path) => join(workspace, path),
        async writeTextFile({ path, content }) {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, content);
        },
        async run({ command }) {
          const sandboxedCommand = command
            .replaceAll("/usr/bin/gh", join(root, "usr/bin/gh"))
            .replaceAll("/usr/local/lib/eve-code", join(root, "usr/local/lib/eve-code"))
            .replaceAll("/usr/local/bin/", `${join(root, "usr/local/bin")}/`);
          try {
            const { stdout, stderr } = await execFileAsync(
              options.shell ?? "sh",
              ["-c", sandboxedCommand],
              { env: { PATH: `${fakeBin}:${process.env.PATH ?? ""}`, TMPDIR: root } },
            );
            return { exitCode: 0, stdout, stderr };
          } catch (error: unknown) {
            const failed = error as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof failed.code === "number" ? failed.code : 1,
              stdout: String(failed.stdout ?? ""),
              stderr: String(failed.stderr ?? ""),
            };
          }
        },
      });
    } catch (error: unknown) {
      caught = error instanceof Error ? error : new Error(String(error));
    }

    const downloaded = await readFile(curlMarker, "utf8").then(
      () => true,
      () => false,
    );
    let installedGhVersion = "";
    try {
      installedGhVersion = (
        await execFileAsync(join(root, "usr/local/lib/eve-code/gh"), ["--version"])
      ).stdout.trim();
    } catch {}

    return { downloaded, error: caught, installedGhVersion };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content);
  await chmod(path, 0o755);
}
