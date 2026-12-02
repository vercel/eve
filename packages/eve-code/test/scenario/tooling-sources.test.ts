import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

test("tooling installer upgrades outdated system gh from the official apt repo and enforces the minimum version", async () => {
  const [upgraded, fresh, exactMin, threeDigitMinor, boundaryOutdated, staleAfterApt] =
    await Promise.all([
      runInstallerScenario({
        initialGhVersion: "gh version 2.46.0 (2025-12-13 Ubuntu 2.46.0-4)",
        hasApt: true,
        officialAptGhVersion: "gh version 2.89.0 (2026-04-01)",
        shell: "sh",
        uid: 1000,
      }),
      runInstallerScenario({
        initialGhVersion: null,
        hasApt: true,
        officialAptGhVersion: "gh version 2.89.0 (2026-04-01)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.82.1 (2025-10-22)",
        hasApt: true,
        officialAptGhVersion: "gh version 2.89.0 (2026-04-01)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.100.0 (2026-10-01)",
        hasApt: true,
        officialAptGhVersion: "gh version 2.89.0 (2026-04-01)",
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.82.0 (2025-10-20)",
        hasApt: false,
      }),
      runInstallerScenario({
        initialGhVersion: "gh version 2.46.0 (2025-12-13 Ubuntu 2.46.0-4)",
        hasApt: true,
        officialAptGhVersion: "gh version 2.46.0 (2025-12-13 Ubuntu 2.46.0-4)",
      }),
    ]);

  assert.equal(upgraded.error, null);
  assert.match(upgraded.installedGhVersion, /^gh version 2\.89\.0/u);
  assert.ok(upgraded.aptLog.some((line) => line.includes("install") && line.includes("gh")));

  assert.equal(fresh.error, null);
  assert.match(fresh.installedGhVersion, /^gh version 2\.89\.0/u);

  assert.equal(exactMin.error, null);
  assert.equal(exactMin.installedGhVersion, "gh version 2.82.1 (2025-10-22)");
  assert.deepEqual(exactMin.aptLog, []);

  assert.equal(threeDigitMinor.error, null);
  assert.equal(threeDigitMinor.installedGhVersion, "gh version 2.100.0 (2026-10-01)");
  assert.deepEqual(threeDigitMinor.aptLog, []);

  assert.match(
    boundaryOutdated.error?.message ?? "",
    /gh >= 2\.82\.1 at \/usr\/bin\/gh \(found 2\.82\.0\)/u,
  );
  assert.match(
    staleAfterApt.error?.message ?? "",
    /gh >= 2\.82\.1 at \/usr\/bin\/gh \(found 2\.46\.0\)/u,
  );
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
      `globalThis.fetch = async (url, init) => {\n  if (String(url).endsWith("/graphql")) {\n    require("node:fs").writeFileSync(process.env.COMMIT_REQUEST, init.body);\n    return Response.json({ data: { createCommitOnBranch: { commit: { oid: process.env.NEW_HEAD } } } });\n  }\n  return Response.json({ object: { sha: process.env.OLD_HEAD } });\n};\n`,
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
  const firstRemoteRead = GH_SIGNED_COMMIT_SOURCE.indexOf("await branchHead(options.branch)");
  const graphql = GH_SIGNED_COMMIT_SOURCE.indexOf('fetch(api + "/graphql"');
  const fetch = GH_SIGNED_COMMIT_SOURCE.indexOf('git("fetch", "origin", options.branch)');
  assert.ok(guard >= 0 && guard < firstRemoteRead && firstRemoteRead < graphql && graphql < fetch);
  assert.match(GH_SIGNED_COMMIT_SOURCE, /git\("reset", "--soft", "FETCH_HEAD"\)/u);
  assert.doesNotMatch(GH_SIGNED_COMMIT_SOURCE, /git\("reset", "--hard"/u);
}

interface InstallerScenarioOptions {
  readonly hasApt: boolean;
  readonly initialGhVersion: string | null;
  readonly officialAptGhVersion?: string;
  readonly shell?: "bash" | "sh";
  readonly uid?: number;
}

const SYSTEM_TOOLS = ["mkdir", "chmod", "head", "rm", "mktemp", "env", "sh", "bash"] as const;
let resolvedSystemTools: Promise<readonly (readonly [string, string])[]> | undefined;

function getSystemTools(): Promise<readonly (readonly [string, string])[]> {
  resolvedSystemTools ??= Promise.all(
    SYSTEM_TOOLS.map(
      async (tool) => [tool, (await execFileAsync("which", [tool])).stdout.trim()] as const,
    ),
  );
  return resolvedSystemTools;
}

async function runInstallerScenario(options: InstallerScenarioOptions): Promise<{
  readonly aptLog: readonly string[];
  readonly error: Error | null;
  readonly installedGhVersion: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "eve-code-installer-"));
  const workspace = join(root, "workspace");
  const fakeBin = join(root, "bin");
  const sysBin = join(root, "sysbin");
  const usrBin = join(root, "usr", "bin");
  const usrLocalBin = join(root, "usr", "local", "bin");
  const aptLogPath = join(root, "apt.log");
  const uid = options.uid ?? 0;
  try {
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(fakeBin, { recursive: true }),
      mkdir(sysBin, { recursive: true }),
      mkdir(usrBin, { recursive: true }),
      mkdir(usrLocalBin, { recursive: true }),
    ]);

    const tools = await getSystemTools();
    await Promise.all(tools.map(([tool, target]) => symlink(target, join(sysBin, tool))));

    await writeExecutable(join(fakeBin, "id"), `#!/bin/sh\necho ${uid}\n`);
    await writeExecutable(join(fakeBin, "dpkg"), "#!/bin/sh\necho amd64\n");
    if (uid !== 0) {
      await writeExecutable(
        join(fakeBin, "sudo"),
        '#!/bin/sh\nif [ "$1" = "-n" ]; then shift; fi\nexec "$@"\n',
      );
    }

    const installJs = join(root, "install.cjs");
    await writeFile(
      installJs,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
let dirMode = false;
let mode = null;
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-d") { dirMode = true; continue; }
  if (args[i] === "-m") { mode = parseInt(args[++i], 8); continue; }
  if (args[i] === "-o" || args[i] === "-g") { i++; continue; }
  rest.push(args[i]);
}
if (dirMode) {
  for (const target of rest) {
    fs.mkdirSync(target, { recursive: true });
    if (mode !== null) fs.chmodSync(target, mode);
  }
} else {
  const [src, dst] = rest;
  fs.copyFileSync(src, dst);
  if (mode !== null) fs.chmodSync(dst, mode);
}
`,
    );
    await writeExecutable(
      join(fakeBin, "install"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(installJs)} "$@"\n`,
    );

    const curlJs = join(root, "curl.cjs");
    await writeFile(
      curlJs,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
let out = null;
let url = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-o") { out = args[++i]; continue; }
  if (!args[i].startsWith("-")) url = args[i];
}
if (url !== "https://cli.github.com/packages/githubcli-archive-keyring.gpg" || !out) {
  process.stderr.write("unexpected curl invocation: " + args.join(" ") + "\\n");
  process.exit(1);
}
fs.writeFileSync(out, "fake-gh-keyring\\n");
`,
    );
    await writeExecutable(
      join(fakeBin, "curl"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(curlJs)} "$@"\n`,
    );

    if (options.hasApt) {
      const aptJs = join(root, "apt-get.cjs");
      await writeFile(
        aptJs,
        `const fs = require("node:fs");
const path = require("node:path");
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(aptLogPath)}, args.join(" ") + "\\n");
if (args[0] === "install" && args.includes("gh")) {
  const keyringPath = path.join(root, "etc/apt/keyrings/githubcli-archive-keyring.gpg");
  const listPath = path.join(root, "etc/apt/sources.list.d/github-cli.list");
  const prefPath = path.join(root, "etc/apt/preferences.d/github-cli");
  const hasKeyring = fs.existsSync(keyringPath) && fs.readFileSync(keyringPath, "utf8") === "fake-gh-keyring\\n";
  const list = fs.existsSync(listPath) ? fs.readFileSync(listPath, "utf8") : "";
  const pref = fs.existsSync(prefPath) ? fs.readFileSync(prefPath, "utf8") : "";
  const official =
    hasKeyring &&
    list.includes("https://cli.github.com/packages") &&
    list.includes("stable main") &&
    list.includes("arch=amd64") &&
    list.includes("signed-by=" + keyringPath) &&
    pref.includes("Package: gh") &&
    pref.includes("Pin: origin cli.github.com");
  const version = official
    ? ${JSON.stringify(options.officialAptGhVersion ?? "gh version 2.89.0 (2026-04-01)")}
    : "gh version 2.46.0 (2025-12-13 Ubuntu 2.46.0-4)";
  const ghPath = path.join(root, "usr/bin/gh");
  fs.writeFileSync(ghPath, "#!/bin/sh\\necho " + JSON.stringify(version) + "\\n");
  fs.chmodSync(ghPath, 0o755);
}
`,
      );
      await writeExecutable(
        join(fakeBin, "apt-get"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(aptJs)} "$@"\n`,
      );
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
            .replaceAll("/usr/local/bin/", `${join(root, "usr/local/bin")}/`)
            .replaceAll("/etc/apt/", `${join(root, "etc/apt")}/`);
          try {
            const { stdout, stderr } = await execFileAsync(
              options.shell ?? "bash",
              ["-c", sandboxedCommand],
              {
                env: { PATH: `${fakeBin}:${usrBin}:${sysBin}` },
              },
            );
            return {
              exitCode: 0,
              stdout: stdout.replaceAll(root, ""),
              stderr: stderr.replaceAll(root, ""),
            };
          } catch (error: unknown) {
            const failed = error as { code?: number; stdout?: string; stderr?: string };
            return {
              exitCode: typeof failed.code === "number" ? failed.code : 1,
              stdout: String(failed.stdout ?? "").replaceAll(root, ""),
              stderr: String(failed.stderr ?? "").replaceAll(root, ""),
            };
          }
        },
      });
    } catch (error: unknown) {
      caught = error instanceof Error ? error : new Error(String(error));
    }

    const aptLogRaw = await readFile(aptLogPath, "utf8").catch(() => "");
    const aptLog = aptLogRaw.split("\n").filter((line) => line.length > 0);
    let installedGhVersion = "";
    try {
      installedGhVersion = (
        await execFileAsync(join(root, "usr/local/lib/eve-code/gh"), ["--version"])
      ).stdout.trim();
    } catch {}

    return { aptLog, error: caught, installedGhVersion };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content);
  await chmod(path, 0o755);
}
