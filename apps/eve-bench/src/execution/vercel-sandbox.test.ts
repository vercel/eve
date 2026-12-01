import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import * as tar from "tar";

import type { JobResult } from "../core/result.ts";
import { paths } from "../options.ts";
import type { StartJobRequest } from "./backend.ts";
import { createRunnerArchive } from "./runner-archive.ts";
import {
  commandStderrSummary,
  DEFAULT_BOOT_COMMAND,
  DEFAULT_INSTALL_COMMAND,
  remoteWorkerRequest,
  resolvedContender,
  VercelSandboxJobBackend,
} from "./vercel-sandbox.ts";

const exec = promisify(execFile);

const result: JobResult = {
  job: "sandbox-job",
  dataset: { name: "terminal-bench", version: "2.0", commit: "abc" },
  harness: "oracle",
  model: "none",
  trials: [
    {
      task: "fix-git",
      attempt: 1,
      harness: "oracle",
      model: "none",
      reward: 1,
      agent: { status: "completed", exitCode: 0, durationMs: 1 },
      verifier: { status: "completed", exitCode: 0, durationMs: 1 },
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
    },
  ],
  summary: { tasks: 1, attempts: 1, resolved: 1, meanReward: 1 },
};

test("git checkout archives are deterministic and enforce the requested HEAD", async () => {
  const revision = (
    await exec("git", ["rev-parse", "HEAD"], { cwd: paths.packageRoot })
  ).stdout.trim();
  const archives = await Promise.all([
    createRunnerArchive(paths.packageRoot, revision, true),
    createRunnerArchive(paths.packageRoot, revision, true),
  ]);
  assert.deepEqual(archives[0], archives[1]);
  assert.equal(archives[0]?.[0], 0x1f);
  assert.equal(archives[0]?.[1], 0x8b);
  const createInputs: Array<{ readonly source?: unknown }> = [];
  const writes = new Map<string, string | Buffer | Uint8Array>();
  const backend = new VercelSandboxJobBackend({
    sourceRevision: revision,
    sourceToken: "runner-token-must-not-be-used",
    runnerArchive: { checkout: paths.packageRoot, requireHead: true },
    setupCommand: "true",
    createSandbox: async (input) => {
      createInputs.push(input);
      return {
        fs: {
          async writeFile(path, content) {
            writes.set(path, content);
          },
          async readFile() {
            return JSON.stringify(result);
          },
        },
        async snapshot() {
          return { snapshotId: "snap_archive", async delete() {} };
        },
        async runCommand(input) {
          return input.detached ? detached(Promise.resolve()) : finished(0);
        },
        async delete() {},
      };
    },
  });
  await backend.start(request());
  // This path archives the real dataset, including its binary fixtures.
  await waitFor(async () => (await backend.status("sandbox-job"))?.state === "completed", 10_000);
  assert.equal(createInputs.length, 2);
  assert.equal(createInputs[0]?.source, undefined);
  assert.deepEqual(createInputs[1]?.source, { type: "snapshot", snapshotId: "snap_archive" });
  const uploaded = writes.get("/tmp/eve-bench-runner.tar.gz");
  assert.ok(Buffer.isBuffer(uploaded));
  assert.deepEqual(uploaded, archives[0]);
  assert.equal((await backend.result("sandbox-job"))?.provenance?.runner?.revision, revision);
});

test("private dataset token is forwarded only to harness preparation", async () => {
  const commands: Array<{ args?: string[]; env?: Record<string, string> }> = [];
  const backend = new VercelSandboxJobBackend({
    sourceRevision: "0123456789012345678901234567890123456789",
    agentSource: {
      repository: "vercel/internal-agents",
      url: "https://github.com/vercel/internal-agents.git",
      revision: "0123456789012345678901234567890123456789",
      path: "agents/d0",
      token: "private-dataset-read-token",
    },
    env: {},
    installCommand: "true",
    bootCommand: "true",
    createSandbox: async () => ({
      fs: {
        async writeFile() {},
        async readFile() {
          return JSON.stringify(result);
        },
      },
      async snapshot() {
        return { snapshotId: "snap_private_dataset", async delete() {} };
      },
      async runCommand(input) {
        commands.push(input);
        return input.detached ? detached(Promise.resolve()) : finished(0);
      },
      async delete() {},
    }),
  });
  await backend.start(request());
  await waitFor(async () => (await backend.status("sandbox-job"))?.state === "completed", 10_000);
  const prepare = commands.find((command) =>
    command.args?.includes("src/execution/prepare-harness.ts"),
  );
  assert.equal(prepare?.env?.EVE_BENCH_CALLER_SOURCE_TOKEN, "private-dataset-read-token");
  for (const command of commands.filter((command) => command !== prepare)) {
    assert.equal(command.env?.EVE_BENCH_CALLER_SOURCE_TOKEN, undefined);
  }
});

test("extracted action archives required files without git metadata or generated dependencies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-extracted-action-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await mkdir(join(root, ".generated"), { recursive: true });
  await writeFile(join(root, "package.json"), "{}\n");
  await writeFile(join(root, "src/sandbox-worker.ts"), "export {};\n");
  await writeFile(join(root, "node_modules/secret.txt"), "excluded\n");
  await writeFile(join(root, ".generated/result.json"), "excluded\n");
  const archive = await createRunnerArchive(root, "a".repeat(40), true);
  const archivePath = join(root, "runner.tar.gz");
  await writeFile(archivePath, archive);
  const entries = (await exec("tar", ["-tzf", archivePath])).stdout;
  assert.match(entries, /(?:^|\n)\.\/package\.json\n/u);
  assert.match(entries, /(?:^|\n)\.\/src\/sandbox-worker\.ts\n/u);
  assert.doesNotMatch(entries, /node_modules|\.generated|\.git/u);
});

test("runner archive fails explicitly for missing revisions and mismatched action HEAD", async () => {
  await assert.rejects(
    createRunnerArchive(paths.packageRoot, "f".repeat(40), true),
    /runner revision .* is not present in the local checkout/u,
  );
  const repo = await mkdtemp(join(tmpdir(), "eve-bench-archive-head-"));
  try {
    const git = (...args: string[]) => exec("git", args, { cwd: repo });
    await git("init", "--quiet");
    await git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "one",
    );
    const previous = (await git("rev-parse", "HEAD")).stdout.trim();
    await git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "two",
    );
    await assert.rejects(
      createRunnerArchive(repo, previous, true),
      /action checkout HEAD .* differs/u,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

for (const { name, timeoutMs, expectedTimeout } of [
  { name: "default 45-minute timeout", timeoutMs: undefined, expectedTimeout: 45 * 60 * 1000 },
  { name: "one-day timeout", timeoutMs: 86_400_000, expectedTimeout: 86_400_000 },
  { name: "two-day timeout", timeoutMs: 2 * 86_400_000, expectedTimeout: 2 * 86_400_000 },
]) {
  test(`snapshot expiration stays fixed at one day with ${name} without changing VM timeouts`, async () => {
    const creates: Array<{ source?: unknown; timeout: number }> = [];
    const expirations: Array<number | undefined> = [];
    const commandTimeouts: Array<number | undefined> = [];
    const deletes: Array<{ deleteOrphanSnapshots?: boolean } | undefined> = [];
    let snapshotDeletes = 0;
    const backend = new VercelSandboxJobBackend({
      sourceRevision: "0123456789012345678901234567890123456789",
      timeoutMs,
      installCommand: "true",
      bootCommand: "true",
      env: {},
      createSandbox: async (input) => {
        creates.push(input);
        return {
          fs: {
            async writeFile() {},
            async readFile() {
              return JSON.stringify(result);
            },
          },
          async snapshot(options) {
            expirations.push(options?.expiration);
            if (options?.expiration !== 0 && (options?.expiration ?? 0) < 86_400_000) {
              throw new Error("Status 400: expiration must be 0 or >= 86400000ms");
            }
            return {
              snapshotId: "snap_expiration",
              async delete() {
                snapshotDeletes++;
              },
            };
          },
          async runCommand(input) {
            if (input.detached) {
              commandTimeouts.push(input.timeoutMs);
              return detached(Promise.resolve());
            }
            return finished(0);
          },
          async delete(options) {
            deletes.push(options);
          },
        };
      },
    });
    await backend.start(request());
    await waitFor(async () => {
      const state = (await backend.status("sandbox-job"))?.state;
      return state === "completed" || state === "failed";
    });
    const status = await backend.status("sandbox-job");
    assert.equal(status?.state, "completed", status?.error ?? "expected job to complete");
    assert.deepEqual(expirations, [86_400_000]);
    assert.deepEqual(
      creates.map((input) => input.timeout),
      [expectedTimeout, expectedTimeout],
    );
    assert.deepEqual(creates[1]?.source, { type: "snapshot", snapshotId: "snap_expiration" });
    assert.deepEqual(commandTimeouts, [expectedTimeout, expectedTimeout, expectedTimeout]);
    // Neither the template nor any trial may reap the job-wide snapshot; the job deletes it explicitly.
    assert.deepEqual(deletes, [{ deleteOrphanSnapshots: false }, { deleteOrphanSnapshots: false }]);
    assert.equal(snapshotDeletes, 1);
  });
}

test("hosted backend requires an immutable source revision", () => {
  assert.throws(
    () =>
      new VercelSandboxJobBackend({
        sourceRevision: "main",
        createSandbox: async () => {
          throw new Error("unexpected");
        },
      }),
    /immutable 40-character commit SHA/u,
  );
});

test("hosted backend enforces the dedicated default concurrency cap before allocation", async () => {
  let creates = 0;
  const backend = new VercelSandboxJobBackend({
    sourceRevision: "0123456789012345678901234567890123456789",
    createSandbox: async () => {
      creates++;
      throw new Error("unexpected");
    },
  });
  await assert.rejects(
    backend.start({ ...request(), concurrency: 17 }),
    /1 to 16 active Sandboxes/u,
  );
  assert.equal(creates, 0);
});

test("an eve job records the agent directory name as its contender, not its harness", () => {
  const agentDir = "/tmp/eve-bench-agent-source/agents/v2";
  assert.equal(resolvedContender("eve", agentDir), "v2");
  assert.equal(resolvedContender("codex", agentDir), undefined);
});

test("hosted worker requests point agent at the checked-out source path", () => {
  const source = {
    repository: "example/agents",
    url: "https://github.com/example/agents.git",
    revision: "a".repeat(40),
    path: "packages/eve",
  };
  const worker = remoteWorkerRequest(
    { ...request(), harness: "eve" },
    "https://github.com/vercel-labs/eve-bench.git",
    source,
  );
  assert.equal(worker.agent, "/tmp/eve-bench-agent-source/packages/eve");
});

test("hosted backend rejects host paths before allocating a Sandbox", async () => {
  let creates = 0;
  const backend = new VercelSandboxJobBackend({
    sourceRevision: "0123456789012345678901234567890123456789",
    createSandbox: async () => {
      creates++;
      throw new Error("unexpected");
    },
  });
  await assert.rejects(
    backend.start({ ...request(), taskDirs: ["/tmp/task"] }),
    /do not accept taskDir/u,
  );
  assert.equal(creates, 0);
});

function request(): StartJobRequest {
  return {
    job: "sandbox-job",
    harness: "oracle",
    model: "none",
    eve: "latest",
    dataset: "terminal-bench-2.0",
    tasks: ["fix-git"],
    attempts: 1,
    concurrency: 1,
    nativeBuild: false,
    reasoning: "high",
    selection: {
      lock: {
        name: "terminal-bench",
        version: "2.0",
        sources: [
          {
            kind: "git",
            url: "https://example.com/tasks.git",
            commit: "abc",
            category: "terminal",
            tasks: ["fix-git"],
          },
        ],
      },
      tasks: ["fix-git"],
      taskDirs: [],
    },
  };
}

function finished(exitCode: number, error = "") {
  return {
    exitCode,
    async stderr() {
      return error;
    },
  };
}

function detached(done: Promise<void>) {
  return {
    cmdId: "command",
    exitCode: null,
    async wait() {
      await done;
      return finished(0);
    },
    async stderr() {
      return "";
    },
    async kill() {},
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not reached");
}

test("default provisioning commands are the checked-in shell scripts", async () => {
  assert.equal(
    DEFAULT_INSTALL_COMMAND,
    await readFile(new URL("./install-sandbox-docker.sh", import.meta.url), "utf8"),
  );
  assert.equal(
    DEFAULT_BOOT_COMMAND,
    await readFile(new URL("./boot-sandbox.sh", import.meta.url), "utf8"),
  );
  assert.match(DEFAULT_INSTALL_COMMAND, /apt-get install -y docker\.io docker-compose-v2/u);
  assert.match(DEFAULT_BOOT_COMMAND, /cgroup\.subtree_control/u);
});

test("failed provisioning commands keep the tail of stderr, where build causes appear", () => {
  assert.equal(commandStderrSummary("  short  "), "short");
  const summary = commandStderrSummary(`${"warning ".repeat(400)}Error: the real cause`);
  assert.ok(summary.length < 2_000);
  assert.match(summary, /^warning /u);
  assert.match(summary, /Error: the real cause$/u);
});

test("workspace subdirectory archive resolves pnpm catalog dependencies deterministically", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "eve-bench-workspace-archive-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const runnerDir = join(repo, "apps/eve-bench");
  await mkdir(join(runnerDir, "src"), { recursive: true });
  await writeFile(
    join(repo, "pnpm-workspace.yaml"),
    [
      "packages:",
      "  - apps/*",
      "catalog:",
      '  "@vercel/sandbox": "4.0.0"',
      '  zod: "4.6.7"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(runnerDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@eve-internal/eve-bench",
        dependencies: { "@vercel/sandbox": "catalog:", zod: "catalog:", tar: "7.5.23" },
        devDependencies: { typescript: "catalog:" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(runnerDir, "src/sandbox-worker.ts"), "export {};\n");
  await exec("git", ["init", "-q"], { cwd: repo });
  await exec("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  await exec("git", ["config", "user.name", "Test"], { cwd: repo });
  await exec("git", ["add", "-A"], { cwd: repo });
  await exec("git", ["commit", "-q", "--no-gpg-sign", "-m", "init"], { cwd: repo });
  const revision = (await exec("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();

  const first = await createRunnerArchive(runnerDir, revision, true);
  const second = await createRunnerArchive(runnerDir, revision, true);
  assert.deepEqual(first, second);

  const extracted = await mkdtemp(join(tmpdir(), "eve-bench-workspace-extracted-"));
  t.after(() => rm(extracted, { recursive: true, force: true }));
  const tarball = join(extracted, "runner.tar.gz");
  await writeFile(tarball, first);
  await tar.extract({ file: tarball, cwd: extracted });
  const manifest = JSON.parse(await readFile(join(extracted, "package.json"), "utf8"));
  assert.deepEqual(manifest.dependencies, {
    "@vercel/sandbox": "4.0.0",
    zod: "4.6.7",
    tar: "7.5.23",
  });
  assert.equal(manifest.devDependencies, undefined);
});
