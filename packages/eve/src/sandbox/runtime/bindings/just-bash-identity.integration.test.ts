import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { JustBashSandbox, type JustBashEnvironmentOptions } from "#sandbox/providers/just-bash.js";
import { executeBashOnSandbox } from "#sandbox/runtime/bash.js";
import { executeReadFileOnSandbox } from "#sandbox/runtime/read-file.js";
import { resolveSandboxSkillWritePath } from "#sandbox/skill-paths.js";

const createScratchDirectory = useTemporaryDirectories();

const GOLDEN_SESSION_ROOT = "just-bash/sessions/e87bbba07bceb2ae5b77ad77";

class QueryCommand {
  readonly name = "query";
  readonly client = new Map([["primary", "db.internal"]]);
  readonly since = new Date(0);
  async execute() {
    return { exitCode: 0, stderr: "", stdout: "" };
  }
}

function createProvider(options?: JustBashEnvironmentOptions) {
  return createSandboxEnvironmentHarness(JustBashSandbox.environment(options));
}

describe("just-bash persisted identities", () => {
  it("keeps custom commands and the filesystem out of the template key", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-template-keys-");

    const plain = await createProvider().prepare({ appRoot });
    const customized = await createProvider({
      experimental: {
        customCommands: [new QueryCommand()],
        filesystem: ({ defaultFilesystem }) => defaultFilesystem,
      },
    }).prepare({ appRoot });

    expect(customized).toEqual(plain);
  });

  it("keys templates by enabled interpreters and keeps the default key", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-interpreter-keys-");

    const plain = await createProvider().prepare({ appRoot });
    const disabled = await createProvider({ javascript: false, python: false }).prepare({
      appRoot,
    });
    const python = await createProvider({ python: true }).prepare({ appRoot });
    const javascript = await createProvider({ javascript: true }).prepare({ appRoot });

    expect(disabled).toEqual(plain);
    expect(
      new Set([plain, python, javascript].map((artifact) => JSON.stringify(artifact))).size,
    ).toBe(3);
  });

  it("records the same session root and state as earlier releases", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-session-state-");
    const provider = createProvider();
    await provider.prepare({ appRoot });

    const { state } = await provider.start({ appRoot, sandboxName: "session_golden" });

    expect(state).toEqual({ rootPath: join(appRoot, GOLDEN_SESSION_ROOT), version: 2 });
  });

  it("opens a template and resumes a session that an earlier release wrote", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-earlier-release-");
    const templateKey = "81d1596e5801b5002c9c98f1";
    const templateRoot = join(appRoot, "just-bash/templates", templateKey);
    await mkdir(join(templateRoot, "fs/workspace"), { recursive: true });
    await writeFile(join(templateRoot, "fs/workspace/notes.txt"), "from the template\n");
    await writeFile(
      join(templateRoot, "metadata.json"),
      `${JSON.stringify({ env: { GREETING: "hello" }, version: 1 }, null, 2)}\n`,
    );
    const sessionRoot = join(appRoot, GOLDEN_SESSION_ROOT);
    await mkdir(join(sessionRoot, "fs/workspace"), { recursive: true });
    await writeFile(join(sessionRoot, "fs/workspace/kept.txt"), "kept\n");
    const provider = createProvider();

    const started = await provider.openSession({
      appRoot,
      prepared: { templateKey },
      sandboxName: "session_new",
    });
    await expect(
      started.sandbox.run({ command: 'cat notes.txt && echo "$GREETING"' }),
    ).resolves.toMatchObject({ exitCode: 0, stdout: "from the template\nhello\n" });

    const resumed = await provider.openSession({
      appRoot,
      existing: { rootPath: sessionRoot, version: 2 },
      prepared: { templateKey },
      sandboxName: "session_golden",
    });
    await expect(resumed.sandbox.readTextFile({ path: "kept.txt" })).resolves.toBe("kept\n");
  });

  it("reads skill reference files at the announced $EVE_SKILLS_DIR path in both bash and read_file", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-skills-parity-");
    const provider = createProvider();
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_skills" });

    const writePath = await resolveSandboxSkillWritePath({
      name: "demo",
      relativePath: "references/x.md",
      sandbox: opened.sandbox,
    });
    expect(writePath).toBe("/workspace/skills/demo/references/x.md");
    await opened.sandbox.writeTextFile({ content: "reference body\n", path: writePath });

    const announced = "$EVE_SKILLS_DIR/demo/references/x.md";
    const viaBash = await opened.sandbox.run({ command: `cat "${announced}"` });
    const viaReadFile = await executeReadFileOnSandbox(opened.sandbox, { filePath: announced });

    expect(viaBash).toMatchObject({ exitCode: 0, stderr: "", stdout: "reference body\n" });
    expect(viaReadFile).toMatchObject({
      content: "1: reference body",
      path: "/workspace/skills/demo/references/x.md",
      totalLines: 1,
      truncated: false,
    });
  });

  it("isolates CPU-bound regex searches off the main thread and interrupts them at commandTimeoutMs", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-timeout-");
    const provider = createProvider({ commandTimeoutMs: 250 });
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_timeout" });

    const chunk = "const x=1;function other(a){return a+1;}";
    const bigLine = `${chunk.repeat(30_000)}someFunction(123);${chunk.repeat(10_000)}\n`;
    await opened.sandbox.writeTextFile({ content: bigLine, path: "big.min.js" });

    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 20);
    try {
      const result = await opened.sandbox.run({
        command: "rg -n -o '.{0,200}[^a-zA-Z]someFunction\\(.{0,240}' big.min.js",
      });
      expect(result.exitCode).toBe(124);
      expect(result.stderr).toContain("timed out after 250ms");
      expect(ticks).toBeGreaterThanOrEqual(3);
    } finally {
      clearInterval(ticker);
    }

    const after = await opened.sandbox.run({ command: "echo recovered" });
    expect(after).toMatchObject({ exitCode: 0, stdout: "recovered\n" });
    await opened.connection.stop();
  });

  it("settles parallel bash calls cleanly without background job claims", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-parallel-");
    const provider = createProvider();
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_parallel" });

    const results = await Promise.all([
      executeBashOnSandbox(opened.sandbox, { command: "gh api repos/vercel/eve" }),
      executeBashOnSandbox(opened.sandbox, { command: "gh api repos/vercel/next.js" }),
      executeBashOnSandbox(opened.sandbox, { command: "echo ok-1" }),
      executeBashOnSandbox(opened.sandbox, { command: "echo ok-2" }),
      executeBashOnSandbox(opened.sandbox, { command: "sleep 5", timeout: 1 }),
    ]);

    expect(results[0]).toMatchObject({ exitCode: 127, status: "completed" });
    expect(results[1]).toMatchObject({ exitCode: 127, status: "completed" });
    expect(results[2]).toMatchObject({ exitCode: 0, status: "completed", stdout: "ok-1\n" });
    expect(results[3]).toMatchObject({ exitCode: 0, status: "completed", stdout: "ok-2\n" });
    expect(results[4]).toMatchObject({ exitCode: 124, status: "completed" });
    await opened.connection.stop();
  });

  it("disables or restricts network access when network is configured", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-network-");
    const disabledProvider = createProvider({ network: false });
    await disabledProvider.prepare({ appRoot });
    const disabled = await disabledProvider.openSession({
      appRoot,
      sandboxName: "session_net_off",
    });
    const offResult = await disabled.sandbox.run({ command: "curl https://example.com" });
    expect(offResult.exitCode).toBe(127);
    await disabled.connection.stop();

    const restrictedProvider = createProvider({
      network: { dangerouslyAllowFullInternetAccess: false },
    });
    await restrictedProvider.prepare({ appRoot });
    const restricted = await restrictedProvider.openSession({
      appRoot,
      sandboxName: "session_net_deny",
    });
    const denyResult = await restricted.sandbox.run({ command: "curl https://example.com" });
    expect(denyResult.exitCode).toBe(7);
    expect(denyResult.stderr).toContain("Network access denied");
    await restricted.connection.stop();
  });

  it("supports experimental customCommands and custom filesystem across the worker boundary", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-experimental-worker-");
    let customFsReads = 0;
    const provider = createProvider({
      experimental: {
        customCommands: [
          {
            name: "greet",
            async execute(args, context) {
              const greeting = await context.fs.readFile("/workspace/greeting.txt");
              return { exitCode: 0, stderr: "", stdout: `${greeting.trim()} ${args.join(" ")}\n` };
            },
          },
        ],
        filesystem: ({ defaultFilesystem }) => ({
          ...defaultFilesystem,
          async readFile(path, opts) {
            customFsReads += 1;
            return await defaultFilesystem.readFile(path, opts);
          },
          readFileBuffer: (path) => defaultFilesystem.readFileBuffer(path),
          writeFile: (path, content, opts) => defaultFilesystem.writeFile(path, content, opts),
          appendFile: (path, content, opts) => defaultFilesystem.appendFile(path, content, opts),
          exists: (path) => defaultFilesystem.exists(path),
          stat: (path) => defaultFilesystem.stat(path),
          lstat: (path) => defaultFilesystem.lstat(path),
          mkdir: (path, opts) => defaultFilesystem.mkdir(path, opts),
          readdir: (path) => defaultFilesystem.readdir(path),
          rm: (path, opts) => defaultFilesystem.rm(path, opts),
          cp: (src, dst, opts) => defaultFilesystem.cp(src, dst, opts),
          mv: (src, dst) => defaultFilesystem.mv(src, dst),
          resolvePath: (base, path) => defaultFilesystem.resolvePath(base, path),
          getAllPaths: () => defaultFilesystem.getAllPaths(),
          chmod: (path, mode) => defaultFilesystem.chmod(path, mode),
          symlink: (target, linkPath) => defaultFilesystem.symlink(target, linkPath),
          link: (existingPath, newPath) => defaultFilesystem.link(existingPath, newPath),
          readlink: (path) => defaultFilesystem.readlink(path),
          realpath: (path) => defaultFilesystem.realpath(path),
          utimes: (path, atime, mtime) => defaultFilesystem.utimes(path, atime, mtime),
        }),
      },
    });
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_experimental" });
    await opened.sandbox.writeTextFile({ content: "hello\n", path: "greeting.txt" });

    const result = await opened.sandbox.run({ command: "greet world && ls && cat greeting.txt" });
    expect(result).toMatchObject({
      exitCode: 0,
      stderr: "",
      stdout: "hello world\ngreeting.txt\nhello\n",
    });
    expect(customFsReads).toBeGreaterThan(0);
    await opened.connection.stop();
  });

  it("aborts the host custom command signal when commandTimeoutMs expires", async () => {
    const appRoot = await createScratchDirectory("eve-just-bash-custom-cmd-abort-");
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<boolean>();
    const provider = createProvider({
      commandTimeoutMs: 1_200,
      experimental: {
        customCommands: [
          {
            name: "slow",
            async execute(_args, context) {
              started.resolve();
              await new Promise<void>((resolve) => {
                if (context.signal?.aborted) {
                  aborted.resolve(true);
                  resolve();
                  return;
                }
                context.signal?.addEventListener(
                  "abort",
                  () => {
                    aborted.resolve(true);
                    resolve();
                  },
                  { once: true },
                );
              });
              return { exitCode: 130, stderr: "aborted", stdout: "" };
            },
          },
        ],
      },
    });
    await provider.prepare({ appRoot });
    const opened = await provider.openSession({ appRoot, sandboxName: "session_slow_cmd" });
    await opened.sandbox.run({ command: "true" });
    const pending = opened.sandbox.run({ command: "slow" });
    await started.promise;
    const result = await pending;
    expect(result.exitCode).toBe(124);
    await expect(aborted.promise).resolves.toBe(true);
    await opened.connection.stop();
  });
});
