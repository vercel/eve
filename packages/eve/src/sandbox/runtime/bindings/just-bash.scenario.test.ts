import { existsSync } from "node:fs";
import { chmod, cp, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { decodeBytesToUtf8, defineCommand, InMemoryFs, MountableFs, ReadWriteFs } from "just-bash";
import { describe, expect, it, vi } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { createSandboxEnvironmentHarness } from "#testing/sandbox/sandbox-provider-harness.js";
import { SandboxSessionGoneError } from "#public/sandbox/provider.js";
import { JustBashSandbox, type JustBashEnvironmentOptions } from "#sandbox/providers/just-bash.js";
import { isPathInsideOrEqual } from "#shared/path-inside.js";
import { BASH_YIELD_SECONDS, executeBashOnSandbox } from "#sandbox/runtime/bash.js";
import { executeGlobOnSandbox } from "#sandbox/runtime/glob-tool.js";
import { executeGrepSearch } from "#sandbox/runtime/grep-search.js";

const createScratchDirectory = useTemporaryDirectories();

function createJustBashProvider(options: JustBashEnvironmentOptions = {}) {
  return createSandboxEnvironmentHarness(JustBashSandbox.environment(options));
}

async function createTemporaryCacheDirectory(label: string): Promise<string> {
  return await createScratchDirectory(`eve-local-sandbox-${label}-`);
}

async function createPrewarmedLocalHandle(input: {
  readonly appRoot: string;
  readonly sandboxName: string;
}) {
  const provider = createJustBashProvider();
  await provider.prepare({
    appRoot: input.appRoot,
  });
  return await provider.openSession({
    appRoot: input.appRoot,
    sandboxName: input.sandboxName,
  });
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value !== undefined) {
      out += decoder.decode(value, { stream: true });
    }
  }
  out += decoder.decode();
  return out;
}

describe("just-bash sandbox file API", () => {
  it("composes a custom filesystem alongside the workspace", async () => {
    const appRoot = await createTemporaryCacheDirectory("custom-filesystem-app");
    const sourceRoot = join(appRoot, "agent");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "instructions.md"), "before");
    let factoryCalls = 0;
    const provider = createJustBashProvider({
      experimental: {
        async filesystem(context) {
          factoryCalls += 1;
          expect(context.resolveProjectPath(".")).toBe(appRoot);
          await context.defaultFilesystem.mkdir("/source", { recursive: true });
          return new MountableFs({
            base: context.defaultFilesystem,
            mounts: [
              {
                filesystem: new ReadWriteFs({
                  allowSymlinks: false,
                  maxFileReadSize: Number.MAX_SAFE_INTEGER,
                  root: sourceRoot,
                }),
                mountPoint: "/source",
              },
            ],
          });
        },
      },
    });

    const handle = await provider.openSession({
      appRoot,
      sandboxName: "session-custom-filesystem",
    });

    expect(factoryCalls).toBe(1);
    expect(await handle.sandbox.readTextFile({ path: "/source/instructions.md" })).toBe("before");
    await expect(
      executeGlobOnSandbox(handle.sandbox, { path: "/source", pattern: "*" }),
    ).resolves.toMatchObject({
      content: "/source/instructions.md",
      count: 1,
      path: "/source",
    });
    await expect(
      executeGrepSearch(
        {
          path: "/source",
          pattern: "before",
          outputMode: "content",
        },
        handle.sandbox,
      ),
    ).rejects.toThrow("outside the workspace");
    await handle.sandbox.writeTextFile({ path: "/workspace/grep-note.txt", content: "before" });
    await expect(
      executeGrepSearch({ pattern: "before", outputMode: "content" }, handle.sandbox),
    ).resolves.toMatchObject({ content: "/workspace/grep-note.txt:1:before", matchCount: 1 });
    await expect(
      executeGrepSearch({ pattern: "[", literal: false, outputMode: "content" }, handle.sandbox),
    ).rejects.toThrow("grep failed");
    await handle.sandbox.writeTextFile({
      content: "after",
      path: "/source/instructions.md",
    });
    await handle.sandbox.writeTextFile({ content: "scratch", path: "scratch.txt" });
    expect(await readFile(join(sourceRoot, "instructions.md"), "utf8")).toBe("after");
    expect(existsSync(join(sourceRoot, "scratch.txt"))).toBe(false);
    await handle.connection.stop();
  });

  it("applies the filesystem factory only to live sessions", async () => {
    const appRoot = await createTemporaryCacheDirectory("filesystem-factory-lifecycle");
    let factoryCalls = 0;
    const provider = createJustBashProvider({
      experimental: {
        async filesystem({ defaultFilesystem }) {
          factoryCalls += 1;
          return defaultFilesystem;
        },
      },
    });

    await provider.prepare({
      appRoot,
      workspace: [{ content: "from template", relativePath: "seed.txt" }],
    });
    expect(factoryCalls).toBe(0);

    const handle = await provider.openSession({
      appRoot,
      sandboxName: "session-filesystem-factory",
    });
    expect(factoryCalls).toBe(1);
    await expect(handle.sandbox.readTextFile({ path: "seed.txt" })).resolves.toBe("from template");
    await handle.connection.stop();
  });

  it("writes a file via the public session and reads it back", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-write-read",
    });

    await handle.sandbox.writeTextFile({ content: "hello world", path: "note.txt" });
    const content = await handle.sandbox.readTextFile({ path: "note.txt" });

    expect(content).toBe("hello world");
  });

  it("passes env vars to a command run via the public session", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("run-env");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-run-env",
    });

    const result = await handle.sandbox.run({
      command: 'echo "$DEPLOY_ENV $AI_AGENT"',
      env: { DEPLOY_ENV: "staging" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("staging eve");
  });

  it("runs bash tool commands directly because just-bash cannot host background jobs", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("bash-tool");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-bash-tool",
    });

    const result = await executeBashOnSandbox(handle.sandbox, {
      command: "echo out; echo err >&2; exit 3",
    });

    expect(result).toEqual({
      exitCode: 3,
      status: "completed",
      stderr: "err\n",
      stdout: "out\n",
      truncated: false,
    });
  });

  it("times out a bash call when its write and every subsequent write stall", async () => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class StalledWrites extends InMemoryFs {
      private stalled = false;

      override async writeFile(...args: Parameters<InMemoryFs["writeFile"]>) {
        if (args[0].endsWith("/held.txt")) {
          this.stalled = true;
          writing.resolve();
        }
        if (this.stalled) await release.promise;
        await super.writeFile(...args);
      }
    }
    const provider = createJustBashProvider({
      experimental: { filesystem: () => new StalledWrites() },
    });
    const handle = await provider.openSession({
      appRoot: await createTemporaryCacheDirectory("stalled-writes"),
      sandboxName: "session-stalled-writes",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = executeBashOnSandbox(handle.sandbox, { command: "printf x > held.txt" });
      await writing.promise;
      await vi.advanceTimersByTimeAsync((BASH_YIELD_SECONDS + 10) * 1000);
      expect(await Promise.race([result, "pending"])).toMatchObject({
        status: "completed",
        exitCode: 124,
      });
    } finally {
      release.resolve();
      vi.useRealTimers();
      await handle.connection.stop();
    }
  });

  it(
    "settles parallel bash calls and concurrent writes on the same session root",
    { timeout: 10_000 },
    async () => {
      const appRoot = await createTemporaryCacheDirectory("parallel-bash");
      const provider = createJustBashProvider();
      await provider.prepare({ appRoot });
      const { state, ...first } = await provider.start({
        appRoot,
        sandboxName: "session-parallel-bash",
      });
      const second = await provider.openSession({
        appRoot,
        existing: state,
        sandboxName: "session-parallel-bash",
      });

      try {
        const [firstEcho, secondEcho] = await Promise.all([
          executeBashOnSandbox(first.sandbox, { command: "echo a" }),
          executeBashOnSandbox(first.sandbox, { command: "echo b" }),
        ]);

        expect(firstEcho).toEqual({
          exitCode: 0,
          status: "completed",
          stderr: "",
          stdout: "a\n",
          truncated: false,
        });
        expect(secondEcho).toEqual({
          exitCode: 0,
          status: "completed",
          stderr: "",
          stdout: "b\n",
          truncated: false,
        });

        const [writtenFromFirst, failedMutation, writtenFromSecond] = await Promise.all([
          executeBashOnSandbox(first.sandbox, { command: "echo from-first > first.txt" }),
          executeBashOnSandbox(first.sandbox, { command: "rm missing.txt" }),
          executeBashOnSandbox(second.sandbox, { command: "echo from-second > second.txt" }),
          first.sandbox.writeTextFile({ content: "from-api\n", path: "api.txt" }),
        ]);

        expect(writtenFromFirst).toMatchObject({ exitCode: 0, status: "completed" });
        expect(failedMutation).toMatchObject({ exitCode: 1, status: "completed" });
        expect(writtenFromSecond).toMatchObject({ exitCode: 0, status: "completed" });
        await expect(first.sandbox.readTextFile({ path: "first.txt" })).resolves.toBe(
          "from-first\n",
        );
        await expect(first.sandbox.readTextFile({ path: "second.txt" })).resolves.toBe(
          "from-second\n",
        );
        await expect(first.sandbox.readTextFile({ path: "api.txt" })).resolves.toBe("from-api\n");
      } finally {
        await first.connection.stop();
        await second.connection.stop();
      }
    },
  );

  it(
    "settles follow-up writes after aborting a concurrent mutation",
    { timeout: 10_000 },
    async () => {
      const appRoot = await createTemporaryCacheDirectory("abort-mutation");
      const writeStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const provider = createJustBashProvider({
        experimental: {
          filesystem({ defaultFilesystem }) {
            return new Proxy(defaultFilesystem, {
              get(target, property) {
                const value: unknown = Reflect.get(target, property, target);
                if (typeof value !== "function") return value;
                if (property !== "writeFile") return value.bind(target);
                return async (
                  path: string,
                  content: string | Uint8Array,
                  options?: Parameters<typeof target.writeFile>[2],
                ) => {
                  if (path.endsWith("/slow.txt")) {
                    writeStarted.resolve();
                    await releaseWrite.promise;
                  }
                  return await target.writeFile(path, content, options);
                };
              },
            });
          },
        },
      });
      const handle = await provider.openSession({
        appRoot,
        sandboxName: "session-abort-mutation",
      });

      try {
        const abortController = new AbortController();
        const abortedWrite = executeBashOnSandbox(
          handle.sandbox,
          { command: "printf slow | tee slow.txt" },
          { abortSignal: abortController.signal },
        ).catch(() => null);
        await writeStarted.promise;

        const keepAlive = handle.sandbox.run({ command: "sleep 0.3" });
        abortController.abort(new Error("abort concurrent write"));
        await abortedWrite;
        releaseWrite.resolve();

        await expect(keepAlive).resolves.toMatchObject({ exitCode: 0 });
        await expect(
          executeBashOnSandbox(handle.sandbox, { command: "echo after > after.txt" }),
        ).resolves.toMatchObject({ exitCode: 0, status: "completed" });
        await expect(handle.sandbox.readTextFile({ path: "after.txt" })).resolves.toBe("after\n");
      } finally {
        releaseWrite.resolve();
        await handle.connection.stop();
      }
    },
  );

  it(
    "preserves InMemoryFs virtual devices and settles parallel writes on mounted filesystems",
    { timeout: 10_000 },
    async () => {
      const appRoot = await createTemporaryCacheDirectory("custom-fs-devices-parallel");
      const inMemoryProvider = createJustBashProvider({
        experimental: {
          filesystem() {
            return new InMemoryFs();
          },
        },
      });
      const inMemoryHandle = await inMemoryProvider.openSession({
        appRoot,
        sandboxName: "session-in-memory",
      });
      try {
        const result = await inMemoryHandle.sandbox.run({
          command: "cat /proc/version && echo ok > /dev/null",
        });
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim().length).toBeGreaterThan(0);
      } finally {
        await inMemoryHandle.connection.stop();
      }

      const mountRoot = join(appRoot, "mounted");
      await mkdir(mountRoot, { recursive: true });
      const mountProvider = createJustBashProvider({
        experimental: {
          async filesystem({ defaultFilesystem }) {
            await defaultFilesystem.mkdir("/mounted", { recursive: true });
            return new MountableFs({
              base: defaultFilesystem,
              mounts: [
                {
                  filesystem: new ReadWriteFs({
                    allowSymlinks: false,
                    maxFileReadSize: Number.MAX_SAFE_INTEGER,
                    root: mountRoot,
                  }),
                  mountPoint: "/mounted",
                },
              ],
            });
          },
        },
      });
      const mountHandle = await mountProvider.openSession({
        appRoot,
        sandboxName: "session-mounted-parallel",
      });
      try {
        const [workspaceWrite, firstMountWrite, secondMountWrite] = await Promise.all([
          executeBashOnSandbox(mountHandle.sandbox, { command: "echo ws > ws.txt" }),
          executeBashOnSandbox(mountHandle.sandbox, { command: "echo mnt1 > /mounted/mnt1.txt" }),
          executeBashOnSandbox(mountHandle.sandbox, { command: "echo mnt2 > /mounted/mnt2.txt" }),
        ]);
        expect(workspaceWrite).toMatchObject({ exitCode: 0, status: "completed" });
        expect(firstMountWrite).toMatchObject({ exitCode: 0, status: "completed" });
        expect(secondMountWrite).toMatchObject({ exitCode: 0, status: "completed" });
        await expect(mountHandle.sandbox.readTextFile({ path: "ws.txt" })).resolves.toBe("ws\n");
        await expect(readFile(join(mountRoot, "mnt1.txt"), "utf8")).resolves.toBe("mnt1\n");
        await expect(readFile(join(mountRoot, "mnt2.txt"), "utf8")).resolves.toBe("mnt2\n");
      } finally {
        await mountHandle.connection.stop();
      }

      const plainRoot = join(appRoot, "plain-object");
      await mkdir(plainRoot, { recursive: true });
      const plainProvider = createJustBashProvider({
        experimental: {
          filesystem() {
            const inner = new ReadWriteFs({
              allowSymlinks: true,
              maxFileReadSize: Number.MAX_SAFE_INTEGER,
              root: plainRoot,
            });
            return Object.freeze({
              appendFile: inner.appendFile.bind(inner),
              chmod: inner.chmod.bind(inner),
              cp: inner.cp.bind(inner),
              exists: inner.exists.bind(inner),
              getAllPaths: inner.getAllPaths.bind(inner),
              link: inner.link.bind(inner),
              lstat: inner.lstat.bind(inner),
              mkdir: inner.mkdir.bind(inner),
              mv: inner.mv.bind(inner),
              readFile: inner.readFile.bind(inner),
              readFileBuffer: inner.readFileBuffer.bind(inner),
              readdir: inner.readdir.bind(inner),
              readlink: inner.readlink.bind(inner),
              realpath: inner.realpath.bind(inner),
              resolvePath: inner.resolvePath.bind(inner),
              rm: inner.rm.bind(inner),
              stat: inner.stat.bind(inner),
              symlink: inner.symlink.bind(inner),
              utimes: inner.utimes.bind(inner),
              writeFile: inner.writeFile.bind(inner),
            });
          },
        },
      });
      const plainHandle = await plainProvider.openSession({
        appRoot,
        sandboxName: "session-plain-object",
      });
      try {
        const [firstPlain, secondPlain] = await Promise.all([
          executeBashOnSandbox(plainHandle.sandbox, { command: "printf p1 | tee p1.txt" }),
          executeBashOnSandbox(plainHandle.sandbox, { command: "printf p2 | tee p2.txt" }),
        ]);
        expect(firstPlain).toMatchObject({ exitCode: 0, status: "completed" });
        expect(secondPlain).toMatchObject({ exitCode: 0, status: "completed" });
        await expect(plainHandle.sandbox.readTextFile({ path: "p1.txt" })).resolves.toBe("p1");
        await expect(plainHandle.sandbox.readTextFile({ path: "p2.txt" })).resolves.toBe("p2");
      } finally {
        await plainHandle.connection.stop();
      }
    },
  );

  it("passes env vars to a process spawned via the public session", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("spawn-env");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-spawn-env",
    });

    const process = await handle.sandbox.spawn({
      command: 'echo "$DEPLOY_ENV"',
      env: { DEPLOY_ENV: "production" },
    });
    const stdout = await collectStream(process.stdout);
    const { exitCode } = await process.wait();

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("production");
  });

  it("readFile returns null for a missing file", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-missing",
    });

    const content = await handle.sandbox.readTextFile({ path: "does-not-exist.txt" });

    expect(content).toBeNull();
  });

  it("writeFile creates parent directories recursively", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-mkdir",
    });

    await handle.sandbox.writeTextFile({
      content: "nested content",
      path: "deep/nested/dir/file.txt",
    });
    const content = await handle.sandbox.readTextFile({ path: "deep/nested/dir/file.txt" });

    expect(content).toBe("nested content");
  });

  it("writeFile overwrites an existing file", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-overwrite",
    });

    await handle.sandbox.writeTextFile({ content: "original", path: "file.txt" });
    await handle.sandbox.writeTextFile({ content: "replaced", path: "file.txt" });
    const content = await handle.sandbox.readTextFile({ path: "file.txt" });

    expect(content).toBe("replaced");
  });

  it("removePath deletes a recursive directory tree", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-remove",
    });

    await handle.sandbox.writeTextFile({
      content: "dynamic skill",
      path: "skills/tenant/SKILL.md",
    });
    await handle.sandbox.writeTextFile({
      content: "policy",
      path: "skills/tenant/references/policy.md",
    });
    await handle.sandbox.removePath({ force: true, path: "skills/tenant", recursive: true });

    await expect(
      handle.sandbox.readTextFile({ path: "skills/tenant/SKILL.md" }),
    ).resolves.toBeNull();
    await expect(
      handle.sandbox.readTextFile({ path: "skills/tenant/references/policy.md" }),
    ).resolves.toBeNull();
  });

  it("preserves files across capture and reconnect", async () => {
    const appRoot = await createTemporaryCacheDirectory("file-api");
    const provider = createJustBashProvider();

    await provider.prepare({
      appRoot,
    });

    const { state, ...firstHandle } = await provider.start({
      appRoot,
      sandboxName: "session-reconnect",
    });
    await firstHandle.sandbox.writeTextFile({
      content: "survives reconnect",
      path: "persisted.txt",
    });

    await firstHandle.connection.stop();

    const { rootPath } = state as { readonly rootPath: string };
    await expect(
      readFile(join(rootPath, "fs", "workspace", "persisted.txt"), "utf8"),
    ).resolves.toBe("survives reconnect");

    const reconnectedHandle = await provider.openSession({
      existing: state,
      appRoot,
      sandboxName: "session-reconnect",
    });
    const content = await reconnectedHandle.sandbox.readTextFile({ path: "persisted.txt" });

    expect(content).toBe("survives reconnect");
  });

  it("removes the session root by key at session end, so the next start is fresh", async () => {
    const appRoot = await createTemporaryCacheDirectory("session-end");
    const provider = createJustBashProvider();
    await provider.prepare({ appRoot });
    const session = { appRoot, sandboxName: "session-end" };
    const handle = await provider.start(session);
    await handle.sandbox.writeTextFile({ content: "left behind", path: "left.txt" });

    await provider.endSession({ ...session, state: null });
    await provider.endSession({ ...session, state: null });

    const fresh = await provider.openSession(session);
    await expect(fresh.sandbox.readTextFile({ path: "left.txt" })).resolves.toBeNull();
  });

  it("supports readFile with line range options", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-line-range",
    });

    await handle.sandbox.writeTextFile({
      content: "alpha\nbeta\ngamma\ndelta\n",
      path: "lines.txt",
    });
    const range = await handle.sandbox.readTextFile({
      path: "lines.txt",
      startLine: 2,
      endLine: 3,
    });

    expect(range).toBe("beta\ngamma\n");
  });

  it("resolves relative paths from the sandbox working directory", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-relative",
    });

    await handle.sandbox.writeTextFile({ content: "relative write", path: "rel.txt" });
    const content = await handle.sandbox.readTextFile({ path: "/workspace/rel.txt" });

    expect(content).toBe("relative write");
  });

  it("runs commands in any working directory, even with a trailing comment", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("working-directory");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-working-directory",
    });
    await handle.sandbox.writeTextFile({ content: "nested", path: "sub/deeper/note.txt" });

    await expect(handle.sandbox.run({ command: "pwd # workspace" })).resolves.toMatchObject({
      exitCode: 0,
      stdout: "/workspace\n",
    });
    await expect(
      handle.sandbox.run({
        command: "pwd; exit 4 # subdirectory",
        workingDirectory: "sub/deeper/..",
      }),
    ).resolves.toMatchObject({ exitCode: 4, stdout: "/workspace/sub\n" });
    await expect(
      handle.sandbox.run({ command: "echo unreachable", workingDirectory: "missing" }),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("/workspace/missing"),
      stdout: "",
    });
    await expect(handle.sandbox.readTextFile({ path: "sub/../sub/deeper/note.txt" })).resolves.toBe(
      "nested",
    );
  });

  it("rejects reading a directory instead of reporting it missing", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-read-directory",
    });
    await handle.sandbox.writeTextFile({ content: "inside", path: "folder/file.txt" });

    await expect(handle.sandbox.readTextFile({ path: "folder" })).rejects.toThrow(/EISDIR/);
  });

  it("preserves Buffer bytes written through the public session", async () => {
    const cacheDirectory = await createTemporaryCacheDirectory("file-api");
    const handle = await createPrewarmedLocalHandle({
      appRoot: cacheDirectory,
      sandboxName: "session-buffer",
    });

    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00]);
    await handle.sandbox.writeBinaryFile({ content: bytes, path: "assets/fixture.bin" });

    const result = await handle.sandbox.run({ command: "wc -c < assets/fixture.bin" });
    expect(result.exitCode).toBe(0);
    expect(Number(result.stdout.trim())).toBe(bytes.length);
  });
});

describe("just-bash custom commands", () => {
  it("forwards custom commands to live sessions", async () => {
    const appRoot = await createTemporaryCacheDirectory("custom-command");
    const provider = createJustBashProvider({
      experimental: {
        customCommands: [
          defineCommand("cap", async (args, context) => {
            if (args[0] === "fail") {
              return { exitCode: 23, stderr: "cap failed\n", stdout: "" };
            }
            return {
              exitCode: 0,
              stderr: "",
              stdout: decodeBytesToUtf8(context.stdin).toUpperCase(),
            };
          }),
        ],
      },
    });
    const handle = await provider.openSession({
      appRoot,
      sandboxName: "session-custom-command",
    });
    await expect(
      handle.sandbox.run({ command: "printf 'hello' | cap > result.txt" }),
    ).resolves.toMatchObject({
      exitCode: 0,
      stdout: "",
    });
    await expect(handle.sandbox.readTextFile({ path: "result.txt" })).resolves.toBe("HELLO");
    await expect(handle.sandbox.run({ command: "cap fail" })).resolves.toMatchObject({
      exitCode: 23,
      stderr: "cap failed\n",
    });
    await handle.connection.stop();
  });
});

describe("just-bash interpreters", () => {
  it("leaves python3 and js-exec unavailable by default", async () => {
    const appRoot = await createTemporaryCacheDirectory("interpreters-default");
    const handle = await createPrewarmedLocalHandle({
      appRoot,
      sandboxName: "session-interpreters-default",
    });

    await expect(
      handle.sandbox.run({ command: "python3 -c 'print(1 + 1)'" }),
    ).resolves.toMatchObject({ exitCode: 127 });
    await expect(
      handle.sandbox.run({ command: "js-exec -c 'console.log(1 + 1)'" }),
    ).resolves.toMatchObject({ exitCode: 127 });
    await handle.connection.stop();
  });

  it("enables python3 and js-exec in preparation and live sessions", async () => {
    const appRoot = await createTemporaryCacheDirectory("interpreters-enabled");
    const provider = createJustBashProvider({
      javascript: true,
      async prepare(session) {
        const python = await session.run({
          command: "python3 -c 'print(1 + 1)' > python.txt",
        });
        const javascript = await session.run({
          command: "js-exec -c 'console.log(2 + 2)' > javascript.txt",
        });
        expect([python.exitCode, javascript.exitCode]).toEqual([0, 0]);
      },
      python: true,
    });
    await provider.prepare({ appRoot });
    const handle = await provider.openSession({
      appRoot,
      sandboxName: "session-interpreters-enabled",
    });

    await expect(handle.sandbox.readTextFile({ path: "python.txt" })).resolves.toBe("2\n");
    await expect(handle.sandbox.readTextFile({ path: "javascript.txt" })).resolves.toBe("4\n");
    await expect(
      handle.sandbox.run({ command: "python3 -c 'print(3 + 3)'" }),
    ).resolves.toMatchObject({ exitCode: 0, stdout: "6\n" });
    await expect(
      handle.sandbox.run({ command: "js-exec -c 'console.log(4 + 4)'" }),
    ).resolves.toMatchObject({ exitCode: 0, stdout: "8\n" });
    await handle.connection.stop();
  });
});

describe("just-bash provider", () => {
  it("creates a fresh session when no template key is requested", async () => {
    const appRoot = await createTemporaryCacheDirectory("fresh-session");
    const provider = createJustBashProvider();

    const handle = await provider.openSession({
      appRoot,
      sandboxName: "session-without-template",
    });
    const result = await handle.sandbox.run({
      command: "find /workspace -maxdepth 2 -type f | sort",
    });

    expect(result.stdout.trim()).toBe("");
  });

  it("creates a session from a prewarmed template with seed files", async () => {
    const appRoot = await createTemporaryCacheDirectory("seed-template");
    const provider = createJustBashProvider();

    await provider.prepare({
      appRoot,
      workspace: [
        {
          content: "# Weather skill\n",
          relativePath: "skills/weather.md",
        },
      ],
    });

    const seededHandle = await provider.openSession({
      appRoot,
      sandboxName: "session-from-repaired-template",
    });
    const result = await seededHandle.sandbox.run({
      command: "find /workspace -maxdepth 3 -type f | sort",
    });

    expect(result.stdout.trim().split("\n")).toEqual(["/workspace/skills/weather.md"]);
  });

  it("keeps a relative symlink from preparation usable and private in each session", async () => {
    const appRoot = await createTemporaryCacheDirectory("relative-symlink");
    const provider = createJustBashProvider({
      async prepare(session) {
        const result = await session.run({
          command:
            "mkdir -p data && echo template > data/notes.txt && ln -s data/notes.txt current.txt",
        });
        expect(result.exitCode).toBe(0);
      },
    });
    await provider.prepare({ appRoot });

    const alice = await provider.openSession({ appRoot, sandboxName: "session-alice" });
    const write = await alice.sandbox.run({
      command: "echo alice > current.txt && readlink current.txt && cat data/notes.txt",
    });
    expect(write).toMatchObject({ exitCode: 0, stdout: "data/notes.txt\nalice\n" });

    const bob = await provider.openSession({ appRoot, sandboxName: "session-bob" });
    await expect(bob.sandbox.readTextFile({ path: "current.txt" })).resolves.toBe("template\n");
  });

  it("opens a prewarmed template after the app moves to a different root", async () => {
    const buildRoot = await createTemporaryCacheDirectory("build-root");
    const runtimeRoot = await createTemporaryCacheDirectory("runtime-root");
    const provider = createJustBashProvider();

    const prepared = await provider.prepare({
      appRoot: buildRoot,
      workspace: [
        {
          content: "# Weather skill\n",
          relativePath: "skills/weather.md",
        },
      ],
    });
    await cp(buildRoot, runtimeRoot, { recursive: true });
    await rm(buildRoot, { force: true, recursive: true });

    const handle = await provider.openSession({
      appRoot: runtimeRoot,
      prepared,
      sandboxName: "session-after-move",
    });
    const result = await handle.sandbox.run({
      command: "find /workspace -maxdepth 3 -type f | sort",
    });

    expect(result.stdout.trim().split("\n")).toEqual(["/workspace/skills/weather.md"]);
  });

  it("keeps a session's files when a later preparation changes the artifact", async () => {
    const appRoot = await createTemporaryCacheDirectory("seed-session");
    const provider = createJustBashProvider();

    await provider.prepare({
      appRoot,
    });

    const { state: initialState, ...initialHandle } = await provider.start({
      appRoot,
      sandboxName: "session-seeded-later",
    });
    await initialHandle.sandbox.writeTextFile({ content: "kept", path: "notes.txt" });
    await initialHandle.connection.stop();

    await provider.prepare({
      appRoot,
      workspace: [
        {
          content: "# Weather skill\n",
          relativePath: "skills/weather.md",
        },
      ],
    });

    const resumed = await provider.openSession({
      existing: initialState,
      appRoot,
      sandboxName: "session-seeded-later",
    });
    await expect(resumed.sandbox.readTextFile({ path: "notes.txt" })).resolves.toBe("kept");
    await expect(resumed.sandbox.readTextFile({ path: "skills/weather.md" })).resolves.toBeNull();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "falls back to a private writable session root when storagePath is read-only",
    async () => {
      const appRoot = await createTemporaryCacheDirectory("readonly-storage");
      const observedStoragePaths: string[] = [];
      const provider = createJustBashProvider({
        experimental: {
          filesystem({ defaultFilesystem, storagePath }) {
            observedStoragePaths.push(storagePath);
            return defaultFilesystem;
          },
        },
      });
      const prepared = await provider.prepare({
        appRoot,
        workspace: [{ content: "from read-only template", relativePath: "seed.txt" }],
      });

      const readOnlyDirs = [join(appRoot, "just-bash"), appRoot];
      const fallbackRoots = new Set<string>();
      const fallbackRootOf = (state: unknown): string =>
        dirname(dirname(dirname((state as { readonly rootPath: string }).rootPath)));
      try {
        for (const directory of readOnlyDirs) {
          await chmod(directory, 0o555);
        }

        const started = await provider.start({
          appRoot,
          prepared,
          sandboxName: "session-readonly-storage",
        });
        const startedRootPath = (started.state as { readonly rootPath: string }).rootPath;
        const firstFallbackRoot = fallbackRootOf(started.state);
        fallbackRoots.add(firstFallbackRoot);
        expect(isPathInsideOrEqual(startedRootPath, appRoot)).toBe(false);
        expect((await lstat(firstFallbackRoot)).mode & 0o777).toBe(0o700);
        await expect(started.sandbox.readTextFile({ path: "seed.txt" })).resolves.toBe(
          "from read-only template",
        );
        await started.sandbox.writeTextFile({ content: "session write", path: "notes.txt" });
        await started.connection.stop();

        const resumed = await provider.openSession({
          appRoot,
          existing: started.state,
          prepared,
          sandboxName: "session-readonly-storage",
        });
        await expect(resumed.sandbox.readTextFile({ path: "notes.txt" })).resolves.toBe(
          "session write",
        );
        expect(observedStoragePaths).toEqual([firstFallbackRoot, firstFallbackRoot]);
        await resumed.connection.stop();

        await provider.endSession({
          appRoot,
          sandboxName: "session-readonly-storage",
          state: null,
        });

        const fresh = await provider.start({
          appRoot,
          prepared,
          sandboxName: "session-readonly-storage",
        });
        expect(fallbackRootOf(fresh.state)).toBe(firstFallbackRoot);
        await expect(fresh.sandbox.readTextFile({ path: "notes.txt" })).resolves.toBeNull();
        await expect(fresh.sandbox.readTextFile({ path: "seed.txt" })).resolves.toBe(
          "from read-only template",
        );
        await fresh.connection.stop();

        await chmod(firstFallbackRoot, 0o755);
        const freshRootPath = (fresh.state as { readonly rootPath: string }).rootPath;
        await expect(
          provider.openSession({
            appRoot,
            existing: fresh.state,
            prepared,
            sandboxName: "session-readonly-storage",
          }),
        ).rejects.toBeInstanceOf(SandboxSessionGoneError);
        await provider.endSession({
          appRoot,
          sandboxName: "session-readonly-storage",
          state: fresh.state,
        });
        expect(existsSync(freshRootPath)).toBe(true);

        const replacement = await provider.start({
          appRoot,
          prepared,
          sandboxName: "session-readonly-storage",
        });
        const replacementRootPath = (replacement.state as { readonly rootPath: string }).rootPath;
        const secondFallbackRoot = fallbackRootOf(replacement.state);
        fallbackRoots.add(secondFallbackRoot);
        expect(secondFallbackRoot).not.toBe(firstFallbackRoot);
        expect((await lstat(secondFallbackRoot)).mode & 0o777).toBe(0o700);
        await replacement.connection.stop();
        await provider.endSession({
          appRoot,
          sandboxName: "session-readonly-storage",
          state: replacement.state,
        });
        expect(existsSync(replacementRootPath)).toBe(false);
      } finally {
        for (const directory of fallbackRoots) {
          await rm(directory, { force: true, recursive: true }).catch(() => {});
        }
        for (const directory of [...readOnlyDirs].reverse()) {
          await chmod(directory, 0o755).catch(() => {});
        }
      }
    },
  );
});
