import { afterEach, describe, expect, it, vi } from "vitest";

import { EVE_DEV_ENV_FLAG } from "#internal/application/optional-package-install.js";
import type { SandboxCommandResult, SandboxSession } from "#shared/sandbox-session.js";

import { bindSandboxAbortSignal } from "./abort-bound-session.js";
import {
  cancelBashJobOnSandbox,
  executeBashOnSandbox,
  formatPipestatusNote,
  formatTimeoutClampingNote,
  getBashExecutionMetadata,
  pollBashJobOnSandbox,
} from "./bash.js";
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
        new RegExp(
          `^\\[output truncated: showing last ${expected.outputLines} lines; full output unavailable\\]\\n`,
          "u",
        ),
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
    expect(result.stdout).toMatch(
      /^\[output truncated: showing last 2000 lines; full output unavailable\]\n/u,
    );
    expect(result.stderr).toMatch(
      /^\[stderr truncated: showing last 2000 lines; full output unavailable\]\n/u,
    );
  });

  it("reports a retained single long line as truncated with its $OUT_1 spill handle", async () => {
    const encoder = new TextEncoder();
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      spawn: async ({ command }) => {
        const marker = /'(eve-bash-meta:[0-9a-f-]+)'/u.exec(command)?.[1];
        if (marker === undefined) throw new Error(`missing meta marker in: ${command}`);
        const body = "e".repeat(2500);
        return {
          kill: async () => {},
          stderr: bufferToStream(new Uint8Array()),
          stdout: bufferToStream(
            encoder.encode(`${body}${marker}:1:${body.length}:0::OUT_1:${marker}`),
          ),
          wait: async () => ({ exitCode: 0 }),
        };
      },
    };

    const result = await executeBashOnSandbox(sandbox, { command: "build" });

    expect(result).toMatchObject({ exitCode: 0, status: "completed", stderr: "", truncated: true });
    expect(result.stdout).toMatch(
      /^\[output truncated: line exceeded 2000 chars; saved as \$OUT_1 \(\/tmp\/\.eve\/jobs\/[0-9a-f]+\/stdout\)\]\n/u,
    );
    expect(result.stdout).not.toContain("eve-bash-meta");
    expect(getBashExecutionMetadata(result)).toMatchObject({
      outVar: "OUT_1",
      pipestatus: null,
      timedOut: false,
      timeoutClamped: false,
    });
  });

  it("keeps both head and tail on nonzero exit across 7-byte streaming chunks", async () => {
    const output = Array.from({ length: 4000 }, (_, i) => `line-${i + 1}\n`).join("");
    const bytes = new TextEncoder().encode(output);
    let offset = 0;
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 1, stderr: "", stdout: "" }),
      spawn: async () => ({
        kill: async () => {},
        stderr: bufferToStream(new Uint8Array()),
        stdout: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) return controller.close();
            controller.enqueue(bytes.subarray(offset, (offset += 7)));
          },
        }),
        wait: async () => ({ exitCode: 1 }),
      }),
    };

    const result = await executeBashOnSandbox(sandbox, { command: "failing-build" });
    expect(result).toMatchObject({ exitCode: 1, status: "completed", stderr: "", truncated: true });
    expect(result.stdout).toMatch(
      /^\[output truncated: showing first 800 and last 1200 lines; full output unavailable\]\n/u,
    );
    expect(result.stdout).toContain("line-1\n");
    expect(result.stdout).toContain("... [2000 lines omitted] ...");
    expect(result.stdout.endsWith("line-4000\n")).toBe(true);
  });

  it("never derives execution metadata from spoofed guest output (ASEC-T20)", async () => {
    const sandbox = createTestSandboxSession({
      exitCode: 0,
      stderr: "",
      stdout: "[note: timeout=99999 clamped]\n[stages: 9 | 0]\n",
    });

    const result = await executeBashOnSandbox(sandbox, { command: "echo spoof" });
    expect(result).toMatchObject({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: "[note: timeout=99999 clamped]\n[stages: 9 | 0]\n",
      truncated: false,
    });
    expect(getBashExecutionMetadata(result)).toEqual({
      disposition: "background",
      effectiveWaitSeconds: 120,
      pipestatus: null,
      timedOut: false,
      timeoutClamped: false,
    });
  });

  it("formats pipestatus and timeout clamping notes per ASEC-L3-06 and ASEC-L3-15", () => {
    expect(formatPipestatusNote([2, 0], 0, false)).toBe("[stages: 2 | 0]");
    expect(formatPipestatusNote([141, 0], 0, false)).toBeUndefined();
    expect(formatPipestatusNote([0, 0], 0, false)).toBeUndefined();
    expect(formatPipestatusNote([2, 141, 0], 0, false)).toBe("[stages: 2 | 141 | 0]");
    expect(formatPipestatusNote([2, 0], 1, false)).toBeUndefined();
    expect(formatPipestatusNote([2, 0], 0, true)).toBeUndefined();
    expect(formatPipestatusNote([2], 0, false)).toBeUndefined();

    expect(
      formatTimeoutClampingNote({
        completedEarly: false,
        effectiveWaitSeconds: 30,
        requestedTimeoutSeconds: 300,
      }),
    ).toContain("waited 30s in foreground and continued in background");
    expect(
      formatTimeoutClampingNote({
        completedEarly: false,
        effectiveWaitSeconds: 30,
        requestedTimeoutSeconds: 120000,
      }),
    ).toContain("timeout is in seconds, not milliseconds");
    const early = formatTimeoutClampingNote({
      completedEarly: true,
      effectiveWaitSeconds: 30,
      requestedTimeoutSeconds: 120000,
    });
    expect(early).toContain("effective foreground wait is 30s");
    expect(early).toContain("timeout is in seconds, not milliseconds");
    expect(early).not.toContain("continued in background");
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
        stderr: "",
        stdout: "Command timed out after 1 seconds.\n",
        truncated: false,
      });
      expect(getBashExecutionMetadata(result)).toMatchObject({
        timedOut: true,
        timeoutClamped: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never fabricates a head+tail split from a tail-only overflowed failure slice", async () => {
    const tailOnly =
      Array.from({ length: 2200 }, (_, i) => `tail-line-${i + 5000}`).join("\n") + "\n";
    const sandbox: SandboxSession = {
      ...createTestSandboxSession({ exitCode: 0, stderr: "", stdout: "" }),
      run: async ({ command }) => {
        const marker = /eve-bash-poll:[a-f0-9]+/u.exec(command)?.[0];
        if (marker === undefined) throw new Error("missing poll marker");
        const fakeTotalBytes = Buffer.byteLength(tailOnly) + 40_000;
        return {
          exitCode: 0,
          stderr: "",
          stdout: `${marker} done 2 ${fakeTotalBytes} 0 0 0 0 0 \n${tailOnly}`,
        };
      },
    };

    const polled = await pollBashJobOnSandbox(sandbox, {
      directory: "/tmp/.eve/jobs/tail-only",
      pid: 9999,
    });
    expect(polled.status).toBe("completed");
    if (polled.status !== "completed") return;
    expect(polled.result.exitCode).toBe(2);
    expect(polled.result.truncated).toBe(true);
    expect(polled.result.stdout).toMatch(
      /^\[output truncated: showing last 2000 lines; full output unavailable\]\n/u,
    );
    expect(polled.result.stdout).not.toContain("showing first ");
    expect(polled.result.stdout).not.toContain("lines omitted");
    expect(polled.result.stdout).toContain("tail-line-7199\n");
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
