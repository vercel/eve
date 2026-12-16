import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

import {
  BASH_YIELD_SECONDS,
  cancelBashJobOnSandbox,
  executeBashOnSandbox,
  pollBashJobOnSandbox,
  timeoutBashJobOnSandbox,
} from "./bash.js";
import { withSessionFastPaths } from "./internal-shell.js";
import { createConnectionSession } from "./session.js";
import { MAX_LINE_LENGTH } from "./truncate-output.js";

const createScratchDirectory = useTemporaryDirectories();

describe("executeBashOnSandbox with a real shell", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not leak launcher positional arguments or variables into the command", async () => {
    const { sandbox } = await createHostSandbox();

    const result = await executeBashOnSandbox(sandbox, {
      command: 'printf "argc=%s arg1=%s arg2=%s d=%s\\n" "$#" "$1" "$2" "${d:-}"',
    });

    expect(result).toEqual({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: "argc=0 arg1= arg2= d=\n",
      truncated: false,
    });
  });

  it("returns a fast command's exit code and separate streams", async () => {
    const { sandbox } = await createHostSandbox();

    const result = await executeBashOnSandbox(sandbox, {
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

  it("names a file with the full output of a truncated stream without a second sandbox call", async () => {
    const { sandbox } = await createHostSandbox();
    const runSpy = vi.spyOn(sandbox, "run");

    const large = await executeBashOnSandbox(sandbox, {
      command: "seq 1 5000; seq 5000 -1 1 >&2",
    });
    const huge = await executeBashOnSandbox(sandbox, {
      command:
        "yes '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' | head -n 9000",
    });
    const small = await executeBashOnSandbox(sandbox, { command: "echo small" });

    expect(runSpy).not.toHaveBeenCalled();
    if (large.status !== "completed") throw new Error(`expected completed: ${large.status}`);
    if (huge.status !== "completed") throw new Error(`expected completed: ${huge.status}`);
    const largePath = /^\[stdout truncated: showing last \d+ lines; full output: (\S+)\]\n/u.exec(
      large.stdout,
    )?.[1];
    const hugePath = /^\[stdout truncated: showing last \d+ lines; full output: (\S+)\]\n/u.exec(
      huge.stdout,
    )?.[1];
    expect(largePath).toBeDefined();
    expect(hugePath).toBeDefined();
    try {
      expect(readFileSync(largePath!, "utf8").split("\n")).toHaveLength(5001);
      expect(large.stdout.endsWith("4999\n5000\n")).toBe(true);
      const stderrPath = join(largePath!, "..", "stderr");
      expect(large.stderr).toContain(`full output: ${stderrPath}`);
      expect(readFileSync(stderrPath, "utf8").split("\n")).toHaveLength(5001);
      expect(large.stderr.endsWith("2\n1\n")).toBe(true);
      expect(huge.stderr).toBe("");
    } finally {
      await rm(join(largePath!, ".."), { force: true, recursive: true });
      await rm(join(hugePath!, ".."), { force: true, recursive: true });
    }
    expect(small).toMatchObject({ exitCode: 0, truncated: false });
    expect(small.stdout).not.toContain("full output");
  });

  it("cleans up lines at the limit and retains a clipped final line without a newline", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs");
    const session = withSessionFastPaths(sandbox, { jobsRoot });
    const intact = await executeBashOnSandbox(session, {
      command: `printf '%${MAX_LINE_LENGTH}s\\n%${MAX_LINE_LENGTH}s' x y`,
    });
    expect(intact.truncated).toBe(false);
    expect(readdirSync(jobsRoot)).toEqual([]);

    const clipped = await executeBashOnSandbox(session, {
      command: `printf '%${MAX_LINE_LENGTH + 1}s' x`,
    });
    expect(clipped).toMatchObject({
      status: "completed",
      exitCode: 0,
      stderr: "",
      truncated: true,
    });
    expect(clipped.stdout).toContain("[truncated]");
    const path = /full output: (.+)\]\n/u.exec(clipped.stdout)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path!, "utf8")).toBe(" ".repeat(MAX_LINE_LENGTH) + "x");
  });

  it("retains a clipped multibyte stderr line when polling a completed job", async () => {
    const { home, sandbox } = await createHostSandbox();
    const directory = join(home, "completed-job");
    const stderr = "🌍".repeat(MAX_LINE_LENGTH / 2 + 1) + "\n";
    await mkdir(directory);
    await writeFile(join(directory, "exit"), "0\n");
    await writeFile(join(directory, "stderr"), stderr);
    await symlink("stderr", join(directory, "stdout"));

    const polled = await pollBashJobOnSandbox(sandbox, { directory, pid: process.pid });
    if (polled.status !== "completed") throw new Error("expected completed job");
    expect(polled.result).toMatchObject({ exitCode: 0, stdout: "", truncated: true });
    expect(polled.result.stderr).toContain(`full output: ${directory}/stderr`);
    expect(readFileSync(join(directory, "stderr"), "utf8")).toBe(stderr);
  });

  it("returns truncated output without a full output path when the jobs directory cannot be created", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "not-a-directory");
    await writeFile(jobsRoot, "");

    const result = await executeBashOnSandbox(withSessionFastPaths(sandbox, { jobsRoot }), {
      command: "seq 1 5000; exit 3",
    });

    expect(result).toMatchObject({ status: "completed", exitCode: 3, stderr: "", truncated: true });
    expect(result.stdout).toMatch(/^\[stdout truncated: showing last \d+ lines\]\n/u);
    expect(result.stdout.endsWith("4999\n5000\n")).toBe(true);
  });

  it("leaves a slow command running, and kill stops its whole process group", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { home, launches, sandbox } = await createHostSandbox();
    await writeFile(join(home, ".bash_profile"), 'echo "Welcome to the sandbox"\n');
    const pidFile = join(home, "child.pid");
    let returned = false;

    const call = executeBashOnSandbox(sandbox, {
      command: `echo first; sleep 60 & echo $! > ${pidFile}; wait`,
    }).finally(() => {
      returned = true;
    });
    const childPid = await readPid(pidFile);
    await vi.advanceTimersByTimeAsync(BASH_YIELD_SECONDS * 1000 - 1);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await call;

    if (result.status !== "running") throw new Error(`expected running: ${JSON.stringify(result)}`);
    expect(result).toMatchObject({ stderr: "", stdout: "first\n", truncated: false });
    expect(result.message).toContain(`still running after ${BASH_YIELD_SECONDS} seconds`);
    expect(result.message).toContain(`kill -- -${result.pid}`);
    await launches[0];
    expect(isProcessAlive(childPid)).toBe(true);

    await runHostBash(`kill -- -${result.pid}`, home);

    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000 });
    const waited = await executeBashOnSandbox(sandbox, { command: waitCommand(result.message) });
    expect(waited.stdout.trim().split("\n").at(-1)).toBe("143");
    await rm(result.outputDirectory, { force: true, recursive: true });
  });

  it("ends the suggested wait when the process group dies without an exit code", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { home, sandbox } = await createHostSandbox();
    const pidFile = join(home, "child.pid");

    const call = executeBashOnSandbox(sandbox, {
      command: `sleep 60 & echo $! > ${pidFile}; wait`,
      timeout: 1,
    });
    await readPid(pidFile);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await call;
    if (result.status !== "running") throw new Error(`expected running: ${JSON.stringify(result)}`);
    await runHostBash(`kill -9 -- -${result.pid}`, home);

    const waited = await executeBashOnSandbox(sandbox, { command: waitCommand(result.message) });

    expect(waited).toMatchObject({
      status: "completed",
      stdout: `process group ${result.pid} exited without an exit code\n`,
    });
    await rm(result.outputDirectory, { force: true, recursive: true });
  });

  it.each([
    { timeout: 120, waitSeconds: 120 },
    { timeout: 3_600, waitSeconds: 120 },
    { timeout: 0, waitSeconds: 1 },
    { timeout: Number.NaN, waitSeconds: BASH_YIELD_SECONDS },
  ])(
    "waits $waitSeconds seconds for timeout $timeout before leaving the command running",
    async ({ timeout, waitSeconds }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { home, sandbox } = await createHostSandbox();
      const pidFile = join(home, "child.pid");
      let returned = false;

      const call = executeBashOnSandbox(sandbox, {
        command: `sleep 60 & echo $! > ${pidFile}; wait`,
        timeout,
      }).finally(() => {
        returned = true;
      });
      await readPid(pidFile);
      await vi.advanceTimersByTimeAsync(waitSeconds * 1000 - 1);
      expect(returned).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await call;

      if (result.status !== "running")
        throw new Error(`expected running: ${JSON.stringify(result)}`);
      expect(result.message).toContain(`still running after ${waitSeconds} seconds`);
      await runHostBash(`kill -- -${result.pid}`, home);
      await executeBashOnSandbox(sandbox, { command: waitCommand(result.message) });
      await rm(result.outputDirectory, { force: true, recursive: true });
    },
  );

  it("stops the command's process group when the call is aborted", async () => {
    const { home, sandbox } = await createHostSandbox();
    const pidFile = join(home, "child.pid");
    const controller = new AbortController();

    const call = executeBashOnSandbox(
      sandbox,
      { command: `sleep 60 & echo $! > ${pidFile}; wait` },
      { abortSignal: controller.signal },
    );
    const childPid = await readPid(pidFile);
    controller.abort();

    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000 });
  });

  it("kills the process group with exit 124 and partial output when onTimeout is kill", async () => {
    const { home, sandbox } = await createHostSandbox();
    const pidFile = join(home, "kill-child.pid");

    const result = await executeBashOnSandbox(
      sandbox,
      {
        command: `echo partial-line; sleep 60 & echo $! > ${pidFile}; wait`,
        timeout: 1,
      },
      { onTimeout: "kill" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toContain("partial-line");
    expect(result.stderr).toContain("Command timed out after 1 seconds and was killed.");
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000 });
  });

  it("polls a running job until completion and cancels a running job cleanly", async () => {
    const { home, sandbox } = await createHostSandbox();

    const finishing = await executeBashOnSandbox(sandbox, {
      command: "echo step-one; echo warn-one >&2; sleep 2; echo step-two; echo warn-two >&2",
      timeout: 1,
    });
    if (finishing.status !== "running") {
      throw new Error(`expected running: ${JSON.stringify(finishing)}`);
    }
    const handoff = { directory: finishing.outputDirectory, pid: finishing.pid };
    const finalPoll = await vi.waitFor(
      async () => {
        const polled = await pollBashJobOnSandbox(sandbox, handoff);
        expect(polled.status).toBe("completed");
        return polled;
      },
      { interval: 200, timeout: 10_000 },
    );
    if (finalPoll.status !== "completed") return;
    expect(finalPoll.result.exitCode).toBe(0);
    expect(finalPoll.result.truncated).toBe(false);
    expect(finalPoll.result.stdout).toContain("step-one");
    expect(finalPoll.result.stdout).toContain("step-two");
    expect(finalPoll.result.stderr).toContain("warn-one");
    expect(finalPoll.result.stderr).toContain("warn-two");
    expect(existsSync(handoff.directory)).toBe(false);

    const pidFile = join(home, "cancel-child.pid");
    const longRunning = await executeBashOnSandbox(sandbox, {
      command: `sleep 60 & echo $! > ${pidFile}; wait`,
      timeout: 1,
    });
    if (longRunning.status !== "running") {
      throw new Error(`expected running: ${JSON.stringify(longRunning)}`);
    }
    const childPid = await readPid(pidFile);
    expect(
      await pollBashJobOnSandbox(sandbox, {
        directory: longRunning.outputDirectory,
        pid: longRunning.pid,
      }),
    ).toEqual({ status: "running" });

    await cancelBashJobOnSandbox(sandbox, {
      directory: longRunning.outputDirectory,
      pid: longRunning.pid,
    });
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000 });
    expect(existsSync(longRunning.outputDirectory)).toBe(false);
  });

  it("keeps the saved output file on disk when onTimeout kill truncates output", async () => {
    const { sandbox } = await createHostSandbox();

    const result = await executeBashOnSandbox(
      sandbox,
      {
        command: "seq 1 5000; sleep 60",
        timeout: 1,
      },
      { onTimeout: "kill" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.exitCode).toBe(124);
    expect(result.truncated).toBe(true);
    const path = /^\[stdout truncated: showing last \d+ lines; full output: (\S+)\]\n/u.exec(
      result.stdout,
    )?.[1];
    expect(path).toBeDefined();
    try {
      expect(existsSync(path!)).toBe(true);
      expect(readFileSync(path!, "utf8")).toContain("5000\n");
    } finally {
      await rm(join(path!, ".."), { force: true, recursive: true });
    }
  });

  it("reports truncation when polled output has 2001 lines without a trailing newline", async () => {
    const { sandbox } = await createHostSandbox();

    const started = await executeBashOnSandbox(sandbox, {
      command: "sleep 2; awk 'BEGIN{for(i=1;i<=2000;i++) print i; printf \"2001\"}'",
      timeout: 1,
    });
    if (started.status !== "running") {
      throw new Error(`expected running: ${JSON.stringify(started)}`);
    }
    const handoff = { directory: started.outputDirectory, pid: started.pid };
    const polled = await vi.waitFor(
      async () => {
        const next = await pollBashJobOnSandbox(sandbox, handoff);
        expect(next.status).toBe("completed");
        return next;
      },
      { interval: 200, timeout: 10_000 },
    );
    if (polled.status !== "completed") return;
    try {
      expect(polled.result.truncated).toBe(true);
      expect(polled.result.stdout).toContain("showing last 2000 lines; full output:");
      expect(existsSync(join(handoff.directory, "stdout"))).toBe(true);
    } finally {
      await rm(handoff.directory, { force: true, recursive: true });
    }
  });

  it("captures the final output tail when timeoutBashJobOnSandbox kills a running job", async () => {
    const { home, sandbox } = await createHostSandbox();
    const pidFile = join(home, "timeout-tail.pid");

    const started = await executeBashOnSandbox(sandbox, {
      command: `echo before-timeout; echo err-before-timeout >&2; sleep 60 & echo $! > ${pidFile}; wait`,
      timeout: 1,
    });
    if (started.status !== "running") {
      throw new Error(`expected running: ${JSON.stringify(started)}`);
    }
    const childPid = await readPid(pidFile);
    const timedOut = await timeoutBashJobOnSandbox(
      sandbox,
      { directory: started.outputDirectory, pid: started.pid },
      "Command timed out after 30 minutes and was killed.",
    );

    expect(timedOut.status).toBe("completed");
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.truncated).toBe(false);
    expect(timedOut.stdout).toContain("before-timeout");
    expect(timedOut.stderr).toContain("err-before-timeout");
    expect(timedOut.stderr).toContain("Command timed out after 30 minutes and was killed.");
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000 });
    expect(existsSync(started.outputDirectory)).toBe(false);
  });

  it("rejects oversized or symlinked exit metadata during pollBashJobOnSandbox without hanging", async () => {
    const { home, sandbox } = await createHostSandbox();
    const exited = spawn("sh", ["-c", "true"]);
    const deadPid = exited.pid!;
    await new Promise<void>((resolve) => exited.once("close", () => resolve()));

    const oversizedDir = join(home, "job-oversized-exit");
    await mkdir(oversizedDir, { recursive: true });
    await writeFile(join(oversizedDir, "exit"), "9".repeat(256 * 1024));
    await writeFile(join(oversizedDir, "stdout"), "done\n");
    await writeFile(join(oversizedDir, "stderr"), "");

    const oversized = await pollBashJobOnSandbox(sandbox, {
      directory: oversizedDir,
      pid: deadPid,
    });
    expect(oversized).toEqual({
      result: {
        exitCode: 1,
        status: "completed",
        stderr: "",
        stdout: "done\n",
        truncated: false,
      },
      status: "completed",
    });

    const symlinkDir = join(home, "job-symlink-exit");
    await mkdir(symlinkDir, { recursive: true });
    await symlink("/dev/zero", join(symlinkDir, "exit"));
    await writeFile(join(symlinkDir, "stdout"), "ok\n");
    await writeFile(join(symlinkDir, "stderr"), "");

    const symlinked = await pollBashJobOnSandbox(sandbox, { directory: symlinkDir, pid: deadPid });
    expect(symlinked).toEqual({
      result: {
        exitCode: 1,
        status: "completed",
        stderr: "",
        stdout: "ok\n",
        truncated: false,
      },
      status: "completed",
    });
  });
});

async function createHostSandbox(): Promise<{
  readonly home: string;
  readonly launches: Promise<unknown>[];
  readonly sandbox: SandboxSession;
}> {
  const home = await createScratchDirectory("eve-bash-");
  const launches: Promise<unknown>[] = [];
  const unsupported = async (): Promise<never> => {
    throw new Error("not used by the bash tool");
  };
  const sandbox = createConnectionSession({
    readFile: unsupported,
    removePath: unsupported,
    stop: unsupported,
    writeFiles: unsupported,
    async spawn(options) {
      const child = spawn("bash", ["-lc", options.command], {
        cwd: home,
        env: { ...process.env, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<{ exitCode: number }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve({ exitCode: code ?? 137 }));
      });
      launches.push(exited);
      options.signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
      return {
        pid: child.pid,
        stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
        stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        async wait() {
          const result = await exited;
          options.signal?.throwIfAborted();
          return result;
        },
        async kill() {
          child.kill("SIGKILL");
        },
      };
    },
  });
  return { home, launches, sandbox };
}

function waitCommand(message: string): string {
  const command = /run `(while [^`]+)`/u.exec(message)?.[1];
  if (command === undefined) throw new Error(`no wait command in: ${message}`);
  return command;
}

async function runHostBash(command: string, home: string): Promise<void> {
  const child = spawn("bash", ["-c", command], { cwd: home, stdio: "ignore" });
  await new Promise((resolve) => child.on("close", resolve));
}

async function readPid(path: string): Promise<number> {
  await vi.waitFor(
    () => expect(existsSync(path) && readFileSync(path, "utf8").trim()).toMatch(/^\d+$/),
    { timeout: 10_000 },
  );
  return Number(readFileSync(path, "utf8"));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
