import { afterEach, describe, expect, it, vi } from "vitest";

import { EVE_DEV_ENV_FLAG } from "#internal/application/optional-package-install.js";
import type { SandboxCommandResult, SandboxSession } from "#shared/sandbox-session.js";

import { bindSandboxAbortSignal } from "./abort-bound-session.js";
import { cancelBashJobOnSandbox, executeBashOnSandbox, pollBashJobOnSandbox } from "./bash.js";
import { withSessionFastPaths } from "./internal-shell.js";
import { bufferToStream } from "./stream-utils.js";
import { MAX_OUTPUT_BYTES, truncateTail } from "./truncate-output.js";

describe("executeBashOnSandbox", () => {
  const previousDevFlag = process.env[EVE_DEV_ENV_FLAG];

  afterEach(() => {
    if (previousDevFlag === undefined) {
      delete process.env[EVE_DEV_ENV_FLAG];
    } else {
      process.env[EVE_DEV_ENV_FLAG] = previousDevFlag;
    }
    vi.restoreAllMocks();
  });

  it("logs sandbox command progress in dev without adding to stderr", async () => {
    process.env[EVE_DEV_ENV_FLAG] = "1";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const sandbox = createTestSandboxSession({
      exitCode: 0,
      stderr: "",
      stdout: "weather-codes.md\n",
    });

    const result = await executeBashOnSandbox(sandbox, { command: "ls -la /workspace" });

    expect(result).toEqual({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: "weather-codes.md\n",
      truncated: false,
    });
    expect(log).toHaveBeenCalledWith("eve: starting sandbox command: ls -la /workspace");
    expect(log).toHaveBeenCalledWith("eve: sandbox command finished (exit 0): ls -la /workspace");
  });

  it.each([
    [
      "short lines before one long line",
      'EXACT-ID-74\nfunction recover() {\n  return "window-1";\n}\n' + "x".repeat(96_000),
    ],
    ["more lines than are kept", Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`).join("")],
    [
      "multibyte long lines past the byte budget",
      `${"é".repeat(2500)}\n${"日本".repeat(1500)}\n`.repeat(20),
    ],
    ["a few lines", "one\ntwo\nthree"],
    ["no output", ""],
  ])("returns what truncateTail keeps from the whole output: %s", async (_name, output) => {
    const bytes = new TextEncoder().encode(output);
    let offset = 0;
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      spawn: async () => ({
        kill: async () => {},
        stderr: bufferToStream(new Uint8Array()),
        stdout: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) return controller.close();
            controller.enqueue(bytes.subarray(offset, (offset += 7)));
          },
        }),
        wait: async () => ({ exitCode: 0 }),
      }),
    };

    const result = await executeBashOnSandbox(sandbox, { command: "build" });

    const expected = truncateTail(output);
    expect(result).toMatchObject({
      stderr: "",
      truncated: expected.truncated || expected.lineTruncated,
    });
    if (expected.truncated) {
      expect(result.stdout).toMatch(
        new RegExp(`^\\[stdout truncated: showing last ${expected.outputLines} lines\\]\\n`, "u"),
      );
      expect(result.stdout.slice(result.stdout.indexOf("\n") + 1)).toBe(expected.output);
    } else {
      expect(result.stdout).toBe(expected.output);
    }
  });

  it(
    "returns the tail of output too large to hold as one string",
    { timeout: 30_000 },
    async () => {
      const line = `${"x".repeat(1023)}\n`;
      const chunk = new TextEncoder().encode(line.repeat(1024));
      let chunks = 2 ** 29 / chunk.byteLength + 1;
      const stdout = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunks-- > 0) controller.enqueue(chunk);
          else controller.close();
        },
      });
      const sandbox: SandboxSession = {
        ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
        spawn: async () => ({
          kill: async () => {},
          stderr: bufferToStream(new Uint8Array()),
          stdout,
          wait: async () => ({ exitCode: 0 }),
        }),
      };

      const result = await executeBashOnSandbox(sandbox, { command: "cat build.log" });

      expect(result).toMatchObject({
        exitCode: 0,
        status: "completed",
        stderr: "",
        truncated: true,
      });
      expect(result.stdout.endsWith(line)).toBe(true);
      expect(Buffer.byteLength(result.stdout)).toBeLessThan(2 * MAX_OUTPUT_BYTES);
    },
  );

  it("returns separate bounded stdout and stderr tails without calling sandbox.run", async () => {
    const encoder = new TextEncoder();
    const run = vi.fn(async () => {
      throw new Error("sandbox.run should not be called");
    });
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      run,
      spawn: async () => ({
        kill: async () => {},
        stderr: bufferToStream(
          encoder.encode(Array.from({ length: 2100 }, (_, i) => `err ${i}\n`).join("")),
        ),
        stdout: bufferToStream(
          encoder.encode(Array.from({ length: 2100 }, (_, i) => `line ${i}\n`).join("")),
        ),
        wait: async () => ({ exitCode: 0 }),
      }),
    };

    const result = await executeBashOnSandbox(sandbox, { command: "build" });

    expect(run).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exitCode: 0, status: "completed", truncated: true });
    expect(result.stdout).toMatch(/^\[stdout truncated: showing last 2000 lines\]\n/u);
    expect(result.stderr).toMatch(/^\[stderr truncated: showing last 2000 lines\]\n/u);
  });

  it("reports a retained single long line as truncated with its output file", async () => {
    const encoder = new TextEncoder();
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      spawn: async ({ command }) => {
        const marker = /'(eve-bash-retained:[0-9a-f-]+)'/u.exec(command)?.[1];
        if (marker === undefined) throw new Error(`missing retained marker in: ${command}`);
        return {
          kill: async () => {},
          stderr: bufferToStream(encoder.encode(`${"e".repeat(2500)}${marker}`)),
          stdout: bufferToStream(encoder.encode(`short${marker}`)),
          wait: async () => ({ exitCode: 0 }),
        };
      },
    };

    const result = await executeBashOnSandbox(sandbox, { command: "build" });

    expect(result).toMatchObject({ exitCode: 0, status: "completed", stdout: "short" });
    expect(result.truncated).toBe(true);
    expect(result.stderr).toMatch(
      /^\[stderr truncated: line exceeded 2000 chars; full output: \/tmp\/\.eve\/jobs\/[0-9a-f]+\/stderr\]\n/u,
    );
    expect(result.stderr).not.toContain("eve-bash-retained");
  });

  it("returns a timeout result instead of throwing AbortError when fallback spawn rejects on signal", async () => {
    vi.useFakeTimers();
    try {
      const sandbox: SandboxSession = {
        ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
        run: async () => ({ exitCode: 0, stderr: "", stdout: "" }),
        spawn: async ({ signal }) => ({
          kill: async () => {},
          stderr: new ReadableStream<Uint8Array>({
            start(controller) {
              signal?.addEventListener("abort", () => {
                controller.error(new DOMException("Aborted", "AbortError"));
              });
            },
          }),
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              signal?.addEventListener("abort", () => {
                controller.error(new DOMException("Aborted", "AbortError"));
              });
            },
          }),
          wait: () =>
            new Promise<{ exitCode: number }>((_resolve, reject) => {
              signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }),
        }),
      };

      const pending = executeBashOnSandbox(sandbox, { command: "sleep 30", timeout: 1 });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result).toEqual({
        exitCode: 124,
        status: "completed",
        stderr: "Command timed out after 1 seconds.\n",
        stdout: "",
        truncated: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("yields a running command via yieldSignal without killing its process group", async () => {
    const runCommands: string[] = [];
    const yieldController = new AbortController();
    const spawned = Promise.withResolvers<void>();
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      run: async ({ command }) => {
        runCommands.push(command);
        const marker = /printf '%s %s %s %s\\n' (eve-bash:[0-9a-f]+)/u.exec(command)?.[1];
        if (marker !== undefined) {
          return { exitCode: 0, stderr: "", stdout: `${marker} 7777 5 0\nhello` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      spawn: async () => {
        spawned.resolve();
        return {
          kill: async () => {},
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          wait: () => new Promise<{ exitCode: number }>(() => {}),
        };
      },
    };

    const pending = executeBashOnSandbox(
      sandbox,
      { command: "sleep 30" },
      { onTimeout: "kill", yieldSeconds: 30, yieldSignal: yieldController.signal },
    );
    await spawned.promise;
    yieldController.abort();
    const result = await pending;

    expect(result).toMatchObject({
      pid: 7777,
      status: "running",
      stdout: "hello",
      yieldedBySignal: true,
    });
    expect(runCommands.some((cmd) => cmd.includes("kill -TERM -- -7777"))).toBe(false);
  });

  it("does not emit an unhandled rejection when yieldSignal is already aborted and child.wait rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const yieldController = new AbortController();
      yieldController.abort();
      const encoder = new TextEncoder();
      const sandbox: SandboxSession = {
        ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
        run: async ({ command }) => {
          const marker = /printf '%s %s %s %s\\n' (eve-bash:[0-9a-f]+)/u.exec(command)?.[1];
          if (marker !== undefined) {
            return { exitCode: 0, stderr: "", stdout: `${marker} 8888 0 0\n` };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
        spawn: async () => ({
          kill: async () => {},
          stderr: bufferToStream(encoder.encode("")),
          stdout: bufferToStream(encoder.encode("")),
          wait: async () => {
            throw new Error("spawn wait crashed after early yield");
          },
        }),
      };

      const result = await executeBashOnSandbox(
        sandbox,
        { command: "sleep 30" },
        { onTimeout: "background", yieldSeconds: 30, yieldSignal: yieldController.signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(result).toMatchObject({ pid: 8888, status: "running", yieldedBySignal: true });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects non-positive process group ids in poll and cancel helpers", async () => {
    const sandbox = {} as SandboxSession;
    await expect(
      pollBashJobOnSandbox(sandbox, { directory: "/tmp/unused", pid: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      cancelBashJobOnSandbox(sandbox, { directory: "/tmp/unused", pid: -1 }),
    ).rejects.toThrow(RangeError);
  });

  it("executes cancelBashJobOnSandbox with a fresh cleanup signal even when the bound turn signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const runSignals: (boolean | undefined)[] = [];
    const baseRun = createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" });
    const runBound = bindSandboxAbortSignal(
      {
        ...baseRun,
        run: async (options) => {
          runSignals.push(options.signal?.aborted);
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      },
      controller.signal,
    );
    await cancelBashJobOnSandbox(runBound, { directory: "/tmp/.eve/jobs/j1", pid: 42 });
    expect(runSignals).toEqual([false]);

    const fastSignals: (boolean | undefined)[] = [];
    const baseFast = withSessionFastPaths(
      createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      {
        runFast: async (options) => {
          fastSignals.push(options.signal?.aborted);
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      },
    );
    const fastBound = bindSandboxAbortSignal(baseFast, controller.signal);
    await cancelBashJobOnSandbox(fastBound, { directory: "/tmp/.eve/jobs/j2", pid: 43 });
    expect(fastSignals).toEqual([false]);
  });

  it("reports provider-side output truncation from SandboxProcess.wait() omitted byte counts", async () => {
    const encoder = new TextEncoder();
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      spawn: async () => ({
        kill: async () => {},
        stderr: bufferToStream(encoder.encode("")),
        stdout: bufferToStream(encoder.encode("tail line 1\ntail line 2\n")),
        wait: async () => ({ exitCode: 0, stdoutOmittedBytes: 120_000 }),
      }),
    };

    const result = await executeBashOnSandbox(sandbox, { command: "dump-logs" });
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain("[stdout truncated: showing last 2 lines");
    expect(result.stdout).toContain("tail line 2");
  });

  it("enforces configurable bash output budgets on completed commands", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
    let launched = "";
    const encoder = new TextEncoder();
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: lines }),
      spawn: async ({ command }) => {
        launched = command;
        return {
          kill: async () => {},
          stderr: bufferToStream(encoder.encode("")),
          stdout: bufferToStream(encoder.encode(lines)),
          wait: async () => ({ exitCode: 0 }),
        };
      },
    };

    const result = await executeBashOnSandbox(
      sandbox,
      { command: "seq 1 10" },
      { maxOutputBytes: 4096, maxOutputLines: 3 },
    );
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain("[stdout truncated: showing last 3 lines");
    expect(result.stdout).toContain("line-8\nline-9\nline-10\n");
    expect(result.stdout).not.toContain("line-7");
    expect(launched).toContain("tail -c 8192");
  });

  it("skips the background job launcher and claimRunningJob when supportsBackgroundJobs is false", async () => {
    const runSpy = vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "" }));
    const killSpy = vi.fn(async () => {});
    let spawnedCommand = "";
    const sandbox = withSessionFastPaths(
      {
        ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
        run: runSpy,
        spawn: async ({ command }: { readonly command: string }) => {
          spawnedCommand = command;
          const deferred = Promise.withResolvers<{ exitCode: number }>();
          return {
            kill: async () => {
              await killSpy();
              deferred.resolve({ exitCode: 124 });
            },
            stderr: new ReadableStream<Uint8Array>({
              start(c) {
                c.close();
              },
            }),
            stdout: new ReadableStream<Uint8Array>({
              start(c) {
                c.close();
              },
            }),
            wait: () => deferred.promise,
          };
        },
      },
      { supportsBackgroundJobs: false },
    );

    const result = await executeBashOnSandbox(
      sandbox,
      { command: "echo direct", timeout: 1 },
      { yieldSeconds: 1 },
    );
    expect(spawnedCommand).toBe("echo direct");
    expect(runSpy).not.toHaveBeenCalled();
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ exitCode: 124, status: "completed" });
  });
});

function createTestSandboxSession(result: SandboxCommandResult): SandboxSession {
  const encoder = new TextEncoder();
  return {
    readBinaryFile: async () => null,
    readFile: async () => null,
    readTextFile: async () => null,
    removePath: async () => {},
    resolvePath: (path) => path,
    run: async () => {
      throw new Error("run is not used by a command that finishes in time");
    },
    spawn: async () => ({
      kill: async () => {},
      stderr: bufferToStream(encoder.encode(result.stderr)),
      stdout: bufferToStream(encoder.encode(result.stdout)),
      wait: async () => ({ exitCode: result.exitCode }),
    }),
    writeBinaryFile: async () => {},
    writeFiles: async () => {},
    writeFile: async () => {},
    writeTextFile: async () => {},
  };
}
