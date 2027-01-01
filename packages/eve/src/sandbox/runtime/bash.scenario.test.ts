import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { bash } from "#tools/provided/bash.js";
import { toolOutputContext } from "#testing/tool-output-context.js";

import { bindSandboxAbortSignal } from "./abort-bound-session.js";
import {
  BASH_YIELD_SECONDS,
  cancelBashJobOnSandbox,
  executeBashOnSandbox,
  getBashExecutionMetadata,
  MAX_SPILL_ENV_BYTES,
  MAX_SPILL_FILES,
  MAX_SPILL_TOTAL_BYTES,
  pollBashJobOnSandbox,
  timeoutBashJobOnSandbox,
} from "./bash.js";
import { SPILL_INDEX_FILE } from "./bash-spill-registry.js";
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

  it("returns a fast command's exit code and chronologically merged streams (ASEC-T08)", async () => {
    const { sandbox } = await createHostSandbox();

    const result = await executeBashOnSandbox(sandbox, {
      command: "{ printf 'A\\n'; printf 'B\\n' >&2; printf 'C\\n'; }; exit 3",
    });

    expect(result).toEqual({
      exitCode: 3,
      status: "completed",
      stderr: "",
      stdout: "A\nB\nC\n",
      truncated: false,
    });

    const suppressed = await executeBashOnSandbox(sandbox, {
      command: "{ printf 'X\\n'; printf 'Y\\n' >&2; } 2>/dev/null",
    });
    expect(suppressed).toEqual({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: "X\n",
      truncated: false,
    });

    const pipedJson = await executeBashOnSandbox(sandbox, {
      command: `{ printf '{"ok":true}\\n'; printf 'warn\\n' >&2; } | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log("parsed:" + d.ok)'`,
    });
    expect(pipedJson.status).toBe("completed");
    if (pipedJson.status !== "completed") return;
    expect(pipedJson.exitCode).toBe(0);
    expect(pipedJson.stderr).toBe("");
    expect(pipedJson.stdout).toContain("parsed:true");
    expect(pipedJson.stdout).toContain("warn");
  });

  it("saves truncated output as $OUT_1 / $OUT_2 without a second sandbox call (ASEC-T12)", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-basic") });
    const runSpy = vi.spyOn(session, "run");

    const large = await executeBashOnSandbox(session, {
      command: "seq 1 5000; seq 5000 -1 1 >&2",
    });
    const huge = await executeBashOnSandbox(session, {
      command:
        "yes '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' | head -n 9000",
    });
    const small = await executeBashOnSandbox(session, { command: "echo small" });

    expect(runSpy).not.toHaveBeenCalled();
    if (large.status !== "completed") throw new Error(`expected completed: ${large.status}`);
    if (huge.status !== "completed") throw new Error(`expected completed: ${huge.status}`);
    const largeMatch =
      /^\[output truncated: showing last \d+ lines; saved as \$(OUT_\d+) \((\S+)\)\]\n/u.exec(
        large.stdout,
      );
    const hugeMatch =
      /^\[output truncated: showing last \d+ lines; saved as \$(OUT_\d+) \((\S+)\)\]\n/u.exec(
        huge.stdout,
      );
    expect(largeMatch?.[1]).toBe("OUT_1");
    expect(hugeMatch?.[1]).toBe("OUT_2");
    const largePath = largeMatch?.[2];
    const hugePath = hugeMatch?.[2];
    expect(largePath).toBeDefined();
    expect(hugePath).toBeDefined();
    expect(readFileSync(largePath!, "utf8").split("\n")).toHaveLength(10001);
    expect(large.stderr).toBe("");
    expect(large.stdout.endsWith("2\n1\n")).toBe(true);
    expect(huge.stderr).toBe("");
    expect(statSync(largePath!).mode & 0o777).toBe(0o444);
    expect(statSync(hugePath!).mode & 0o777).toBe(0o444);

    const wrapped = bindSandboxAbortSignal(session, new AbortController().signal);
    const reused = await executeBashOnSandbox(wrapped, {
      command:
        'printf "%s|%s|%s\\n" "$(head -n 1 "$OUT_1")" "$(wc -l < "$OUT_2" | tr -d " ")" "$OUT_1"',
    });
    expect(reused).toMatchObject({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: `1|9000|${largePath}\n`,
      truncated: false,
    });
    expect(small).toMatchObject({ exitCode: 0, truncated: false });
    expect(small.stdout).not.toContain("saved as");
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
    const path = /saved as \$OUT_1 \((.+)\)\]\n/u.exec(clipped.stdout)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path!, "utf8")).toBe(" ".repeat(MAX_LINE_LENGTH) + "x");
  });

  it("refuses symlinked stdout and retains a clipped multibyte legacy stderr line when polling a completed job (ASEC-T13)", async () => {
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
    expect(polled.result.stderr).toContain(`saved as $OUT_1 (${directory}/stderr)`);
    expect(readFileSync(join(directory, "stderr"), "utf8")).toBe(stderr);

    const fifoDir = join(home, "fifo-job");
    await mkdir(fifoDir);
    await writeFile(join(fifoDir, "exit"), "0\n");
    await runHostBash(`mkfifo ${JSON.stringify(join(fifoDir, "stdout"))}`, home);
    const fifoPolled = await pollBashJobOnSandbox(sandbox, {
      directory: fifoDir,
      pid: process.pid,
    });
    if (fifoPolled.status !== "completed") throw new Error("expected completed fifo job");
    expect(fifoPolled.result).toMatchObject({
      exitCode: 0,
      stderr: "",
      stdout: "",
      truncated: false,
    });
    expect(getBashExecutionMetadata(fifoPolled.result)?.outVar).toBeUndefined();
  });

  it("returns head+tail truncated output marked unavailable when the jobs directory cannot be created", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "not-a-directory");
    await writeFile(jobsRoot, "");

    const result = await executeBashOnSandbox(withSessionFastPaths(sandbox, { jobsRoot }), {
      command: "seq 1 5000; exit 3",
    });

    expect(result).toMatchObject({ status: "completed", exitCode: 3, stderr: "", truncated: true });
    expect(result.stdout).toMatch(
      /^\[output truncated: showing first \d+ and last \d+ lines; full output unavailable\]\n/u,
    );
    expect(result.stdout).toContain("\n1\n2\n");
    expect(result.stdout).toContain("lines omitted");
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
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("partial-line");
    expect(result.stdout).toContain("Command timed out after 1 seconds and was killed.");
    expect(getBashExecutionMetadata(result)).toMatchObject({
      disposition: "kill",
      timedOut: true,
    });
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
    expect(finalPoll.result.stderr).toBe("");
    expect(finalPoll.result.stdout).toContain("step-one");
    expect(finalPoll.result.stdout).toContain("step-two");
    expect(finalPoll.result.stdout).toContain("warn-one");
    expect(finalPoll.result.stdout).toContain("warn-two");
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

  it("keeps the saved output file on disk as read-only $OUT_1 with head+tail when onTimeout kill truncates output", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-kill-save") });

    const result = await executeBashOnSandbox(
      session,
      {
        command: "seq 1 5000; sleep 60",
        timeout: 1,
      },
      { onTimeout: "kill" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toBe("");
    expect(result.truncated).toBe(true);
    expect(result.stdout).toContain("\n1\n2\n");
    expect(result.stdout).toContain("5000\n");
    const path =
      /^\[output truncated: showing first \d+ and last \d+ lines; saved as \$OUT_1 \((\S+)\)\]\n/u.exec(
        result.stdout,
      )?.[1];
    expect(path).toBeDefined();
    expect(existsSync(path!)).toBe(true);
    expect(statSync(path!).mode & 0o777).toBe(0o444);
    expect(readFileSync(path!, "utf8")).toContain("5000\n");
  });

  it("reports truncation with $OUT_1 when polled output has 2001 lines without a trailing newline", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-poll-2001") });

    const started = await executeBashOnSandbox(session, {
      command: "sleep 2; awk 'BEGIN{for(i=1;i<=2000;i++) print i; printf \"2001\"}'",
      timeout: 1,
    });
    if (started.status !== "running") {
      throw new Error(`expected running: ${JSON.stringify(started)}`);
    }
    const handoff = { directory: started.outputDirectory, pid: started.pid };
    const polled = await vi.waitFor(
      async () => {
        const next = await pollBashJobOnSandbox(session, handoff);
        expect(next.status).toBe("completed");
        return next;
      },
      { interval: 200, timeout: 10_000 },
    );
    if (polled.status !== "completed") return;
    expect(polled.result.truncated).toBe(true);
    expect(polled.result.stdout).toContain("showing last 2000 lines; saved as $OUT_1");
    expect(existsSync(join(handoff.directory, "stdout"))).toBe(true);
    expect(statSync(join(handoff.directory, "stdout")).mode & 0o777).toBe(0o444);
  });

  it("captures the final merged output when timeoutBashJobOnSandbox kills a running job", async () => {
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
    expect(timedOut.stderr).toBe("");
    expect(timedOut.stdout).toContain("before-timeout");
    expect(timedOut.stdout).toContain("err-before-timeout");
    expect(timedOut.stdout).toContain("Command timed out after 30 minutes and was killed.");
    expect(getBashExecutionMetadata(timedOut)?.timedOut).toBe(true);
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

  it("observes terminal Bash PIPESTATUS safely without enabling pipefail (ASEC-T05, ASEC-T09, ASEC-T10)", async () => {
    const { home, sandbox } = await createHostSandbox();
    const quotedJobsRoot = join(home, "dir's jobs");
    const session = withSessionFastPaths(sandbox, { jobsRoot: quotedJobsRoot });

    const literal = await executeBashOnSandbox(session, {
      command: "printf '%s\\n' '$args.literal'",
    });
    expect(literal).toMatchObject({ exitCode: 0, stdout: "$args.literal\n" });

    const upstreamFail = await executeBashOnSandbox(session, {
      command: "(echo before; exit 2) | cat",
    });
    expect(upstreamFail).toMatchObject({ exitCode: 0, stderr: "", stdout: "before\n" });
    expect(getBashExecutionMetadata(upstreamFail)?.pipestatus).toEqual([2, 0]);
    expect(await bash.toModelOutput!(upstreamFail, toolOutputContext("bash", "ps_1"))).toEqual({
      type: "text",
      value: "before\n[stages: 2 | 0]",
    });

    const sigpipe = await executeBashOnSandbox(session, {
      command: "(exit 141) | cat",
    });
    expect(sigpipe).toMatchObject({ exitCode: 0, stderr: "", stdout: "" });
    expect(getBashExecutionMetadata(sigpipe)?.pipestatus).toEqual([141, 0]);
    expect(await bash.toModelOutput!(sigpipe, toolOutputContext("bash", "ps_2"))).toEqual({
      type: "text",
      value: "(no output)",
    });

    const ifsComma = await executeBashOnSandbox(session, {
      command: "IFS=,; (exit 2) | cat",
    });
    expect(getBashExecutionMetadata(ifsComma)?.pipestatus).toEqual([2, 0]);
    expect(await bash.toModelOutput!(ifsComma, toolOutputContext("bash", "ps_3"))).toEqual({
      type: "text",
      value: "(no output)\n[stages: 2 | 0]",
    });

    const guestTrap = await executeBashOnSandbox(session, {
      command: `trap 'printf "custom\\n"' EXIT; (exit 2) | cat`,
    });
    expect(guestTrap).toMatchObject({ exitCode: 0, stderr: "", stdout: "custom\n" });
    expect(getBashExecutionMetadata(guestTrap)?.pipestatus).toBeNull();
    expect(await bash.toModelOutput!(guestTrap, toolOutputContext("bash", "ps_4"))).toEqual({
      type: "text",
      value: "custom\n",
    });

    const degradedExec = await executeBashOnSandbox(session, { command: "exec true" });
    expect(degradedExec).toMatchObject({ exitCode: 0, stderr: "", stdout: "" });
    expect(getBashExecutionMetadata(degradedExec)?.pipestatus).toBeNull();

    const degradedEval = await executeBashOnSandbox(session, {
      command: "eval '(exit 2) | cat'",
    });
    expect(degradedEval).toMatchObject({ exitCode: 0 });
    expect(await bash.toModelOutput!(degradedEval, toolOutputContext("bash", "ps_5"))).toEqual({
      type: "text",
      value: "(no output)",
    });

    const syntaxErr = await executeBashOnSandbox(session, { command: "if then" });
    expect(syntaxErr.status).toBe("completed");
    if (syntaxErr.status === "completed") {
      expect(syntaxErr.exitCode).not.toBe(0);
      expect(syntaxErr.stdout).toMatch(/line [01]:/u);
      const rendered = await bash.toModelOutput!(syntaxErr, toolOutputContext("bash", "ps_syn"));
      expect(rendered).toMatchObject({ type: "error-text" });
      if (rendered.type === "error-text") {
        expect(rendered.value).not.toContain("[stages:");
      }
    }

    const leadingDash = await executeBashOnSandbox(session, { command: "-not-a-bash-flag" });
    expect(leadingDash.status).toBe("completed");
    if (leadingDash.status === "completed") {
      expect(leadingDash.exitCode).toBe(127);
      expect(leadingDash.stdout).not.toContain("invalid option");
    }

    const nestedBashEnv = await executeBashOnSandbox(session, {
      command: 'bash -c \'printf "env=%s\\n" "${BASH_ENV:-}"\'',
    });
    expect(nestedBashEnv).toMatchObject({ exitCode: 0, stdout: "env=\n" });
  });

  it("uses head+tail above the 512 KiB launcher threshold on nonzero exit and tail-only on exit 0 (ASEC-T11, ASEC-T19)", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-big") });

    const okBig = await executeBashOnSandbox(session, {
      command: "awk 'BEGIN{for(i=1;i<=12000;i++) printf \"row-%05d %050d\\n\", i, i}'",
    });
    expect(okBig).toMatchObject({ exitCode: 0, status: "completed", stderr: "", truncated: true });
    expect(okBig.stdout).toContain("showing last ");
    expect(okBig.stdout).not.toContain("row-00001 ");
    expect(okBig.stdout).toContain("row-12000 ");

    const failBig = await executeBashOnSandbox(session, {
      command: "awk 'BEGIN{for(i=1;i<=12000;i++) printf \"row-%05d %050d\\n\", i, i}'; exit 124",
    });
    expect(failBig).toMatchObject({
      exitCode: 124,
      status: "completed",
      stderr: "",
      truncated: true,
    });
    expect(failBig.stdout).toContain("showing first ");
    expect(failBig.stdout).toContain("row-00001 ");
    expect(failBig.stdout).toContain("omitted");
    expect(failBig.stdout).toContain("row-12000 ");
    expect(getBashExecutionMetadata(failBig)).toMatchObject({
      outVar: "OUT_2",
      timedOut: false,
    });
  });

  it("enforces bounded monotonic $OUT_N eviction, oversized rejection, and concurrent allocation (ASEC-T12)", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-evict");
    const session = withSessionFastPaths(sandbox, { jobsRoot });

    const [first, second] = await Promise.all([
      executeBashOnSandbox(session, { command: "seq 1 3000" }),
      executeBashOnSandbox(session, { command: "seq 10001 13000" }),
    ]);
    const meta1 = getBashExecutionMetadata(first);
    const meta2 = getBashExecutionMetadata(second);
    expect([meta1?.outVar, meta2?.outVar].sort()).toEqual(["OUT_1", "OUT_2"]);
    const out1Path = meta1?.outVar === "OUT_1" ? meta1.outPath! : meta2!.outPath!;
    const out2Path = meta1?.outVar === "OUT_2" ? meta1.outPath! : meta2!.outPath!;
    expect(existsSync(out1Path)).toBe(true);
    expect(existsSync(out2Path)).toBe(true);

    const lines = [
      `next ${MAX_SPILL_FILES + 1}`,
      `entry 1 60000 ${out1Path.split("/").slice(-2, -1)[0]!} stdout`,
      `entry 2 60000 ${out2Path.split("/").slice(-2, -1)[0]!} stdout`,
    ];
    for (let i = 3; i <= MAX_SPILL_FILES; i++) {
      const job = `seed_${i}`;
      await mkdir(join(jobsRoot, job), { recursive: true });
      await writeFile(join(jobsRoot, job, "stdout"), `seed-${i}\n`);
      lines.push(`entry ${i} 60000 ${job} stdout`);
    }
    await writeFile(join(jobsRoot, SPILL_INDEX_FILE), `${lines.join("\n")}\n`);

    const spill33 = await executeBashOnSandbox(session, { command: "seq 20001 23000" });
    expect(getBashExecutionMetadata(spill33)?.outVar).toBe(`OUT_${MAX_SPILL_FILES + 1}`);
    expect(existsSync(out1Path)).toBe(false);
    expect(existsSync(out2Path)).toBe(true);

    const checkEnv = await executeBashOnSandbox(session, {
      command: `printf "1=%s 2=%s 33=%s\\n" "\${OUT_1:-}" "\${OUT_2:+set}" "\${OUT_${MAX_SPILL_FILES + 1}:+set}"`,
    });
    expect(checkEnv).toMatchObject({ exitCode: 0, stdout: "1= 2=set 33=set\n" });

    const oversized = await executeBashOnSandbox(session, {
      command: `node -e 'require("node:fs").ftruncateSync(1, ${MAX_SPILL_TOTAL_BYTES + 1024})'`,
    });
    expect(oversized).toMatchObject({ exitCode: 0, truncated: true });
    expect(oversized.stdout).toContain("full output unavailable");
    expect(getBashExecutionMetadata(oversized)?.outVar).toBeUndefined();

    const longRoot = join(home, "a".repeat(160), "b".repeat(160), "c".repeat(160), "jobs-env-cap");
    await mkdir(longRoot, { recursive: true });
    const envLines = ["next 32"];
    for (let i = 1; i <= 31; i++) {
      const job = `envjob_${String(i).padStart(2, "0")}`;
      await mkdir(join(longRoot, job), { recursive: true });
      await writeFile(join(longRoot, job, "stdout"), `env-${i}\n`);
      envLines.push(`entry ${i} 1024 ${job} stdout`);
    }
    await writeFile(join(longRoot, SPILL_INDEX_FILE), `${envLines.join("\n")}\n`);
    const envSession = withSessionFastPaths(sandbox, { jobsRoot: longRoot });
    const envSpill = await executeBashOnSandbox(envSession, { command: "seq 1 3000" });
    expect(getBashExecutionMetadata(envSpill)?.outVar).toBe("OUT_32");
    expect(existsSync(join(longRoot, "envjob_01", "stdout"))).toBe(false);
    const remainingEntries = readFileSync(join(longRoot, SPILL_INDEX_FILE), "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("entry "));
    const envBytes = remainingEntries.reduce((sum, line) => {
      const [, id, , job, stream] = line.split(" ");
      return sum + Buffer.byteLength(`OUT_${id}=${longRoot}/${job}/${stream}`) + 1;
    }, 0);
    expect(envBytes).toBeLessThanOrEqual(MAX_SPILL_ENV_BYTES);
  });

  it("preserves $OUT_N handles and eviction accounting across fresh SandboxSession and SandboxConnection reconnections, and resets on recreate", async () => {
    const firstHost = await createHostSandbox();
    const jobsRoot = join(firstHost.home, "jobs-reconnect");
    const step1 = withSessionFastPaths(firstHost.sandbox, { jobsRoot });

    const spill1 = await executeBashOnSandbox(step1, { command: "seq 1 3000" });
    const meta1 = getBashExecutionMetadata(spill1);
    expect(meta1?.outVar).toBe("OUT_1");
    expect(meta1?.outPath).toBeDefined();

    const reopenedHost = await createHostSandbox();
    const step2 = withSessionFastPaths(reopenedHost.sandbox, { jobsRoot });

    const readFromStep2 = await executeBashOnSandbox(step2, {
      command: 'printf "path=%s lines=%s\\n" "${OUT_1:-missing}" "$(wc -l < "$OUT_1" | tr -d " ")"',
    });
    expect(readFromStep2).toMatchObject({
      exitCode: 0,
      status: "completed",
      stdout: `path=${meta1!.outPath} lines=3000\n`,
    });

    const spill2 = await executeBashOnSandbox(step2, { command: "seq 5001 8000" });
    expect(getBashExecutionMetadata(spill2)?.outVar).toBe("OUT_2");

    const recreatedHost = await createHostSandbox();
    const recreated = withSessionFastPaths(recreatedHost.sandbox, {
      jobsRoot: join(recreatedHost.home, "jobs-fresh-vm"),
    });
    const afterRecreate = await executeBashOnSandbox(recreated, {
      command: 'printf "old=%s\\n" "${OUT_1:-unset}"',
    });
    expect(afterRecreate).toMatchObject({ exitCode: 0, stdout: "old=unset\n" });
    const freshSpill = await executeBashOnSandbox(recreated, { command: "seq 1 3000" });
    expect(getBashExecutionMetadata(freshSpill)?.outVar).toBe("OUT_1");
  });

  it("evicts legacy dual-stream spills without deleting retained siblings, handles mixed oversized siblings, and deduplicates repeat polls", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-legacy");
    const session = withSessionFastPaths(sandbox, { jobsRoot });

    const dualDir = join(jobsRoot, "legacy_dual");
    await mkdir(dualDir, { recursive: true });
    await writeFile(join(dualDir, "exit"), "0\n");
    await writeFile(join(dualDir, "stdout"), "dual-stdout-tail\n");
    await truncate(join(dualDir, "stdout"), 42 * 1024 * 1024);
    await writeFile(join(dualDir, "stderr"), "dual-stderr-tail\n");
    await truncate(join(dualDir, "stderr"), 42 * 1024 * 1024);

    const dualPoll = await pollBashJobOnSandbox(session, { directory: dualDir, pid: 999_999 });
    expect(dualPoll.status).toBe("completed");
    if (dualPoll.status !== "completed") return;
    expect(existsSync(join(dualDir, "stdout"))).toBe(false);
    expect(existsSync(join(dualDir, "stderr"))).toBe(true);
    expect(dualPoll.result.stdout).toContain("full output unavailable");
    expect(dualPoll.result.stdout).not.toContain("saved as $OUT_1");
    expect(dualPoll.result.stderr).toContain("saved as $OUT_2");
    expect(getBashExecutionMetadata(dualPoll.result)?.outVar).toBe("OUT_2");

    const repeatPoll = await pollBashJobOnSandbox(session, { directory: dualDir, pid: 999_999 });
    expect(repeatPoll.status).toBe("completed");
    if (repeatPoll.status !== "completed") return;
    expect(getBashExecutionMetadata(repeatPoll.result)?.outVar).toBe("OUT_2");
    expect(existsSync(join(dualDir, "stderr"))).toBe(true);

    const mixedA = join(jobsRoot, "legacy_big_out");
    await mkdir(mixedA, { recursive: true });
    await writeFile(join(mixedA, "exit"), "0\n");
    await writeFile(join(mixedA, "stdout"), "huge\n");
    await truncate(join(mixedA, "stdout"), MAX_SPILL_TOTAL_BYTES + 1024);
    await writeFile(join(mixedA, "stderr"), "err-line\n".repeat(7000));

    const mixedAPoll = await pollBashJobOnSandbox(session, { directory: mixedA, pid: 999_998 });
    expect(mixedAPoll.status).toBe("completed");
    if (mixedAPoll.status !== "completed") return;
    expect(existsSync(join(mixedA, "stdout"))).toBe(false);
    expect(existsSync(join(mixedA, "stderr"))).toBe(true);
    expect(mixedAPoll.result.stdout).toContain("full output unavailable");
    expect(mixedAPoll.result.stderr).toContain("saved as $OUT_3");

    const mixedB = join(jobsRoot, "legacy_big_err");
    await mkdir(mixedB, { recursive: true });
    await writeFile(join(mixedB, "exit"), "0\n");
    await writeFile(join(mixedB, "stdout"), "out-line\n".repeat(7000));
    await writeFile(join(mixedB, "stderr"), "huge\n");
    await truncate(join(mixedB, "stderr"), MAX_SPILL_TOTAL_BYTES + 1024);

    const mixedBPoll = await pollBashJobOnSandbox(session, { directory: mixedB, pid: 999_997 });
    expect(mixedBPoll.status).toBe("completed");
    if (mixedBPoll.status !== "completed") return;
    expect(existsSync(join(mixedB, "stdout"))).toBe(true);
    expect(existsSync(join(mixedB, "stderr"))).toBe(false);
    expect(mixedBPoll.result.stdout).toContain("saved as $OUT_4");
    expect(mixedBPoll.result.stderr).toContain("full output unavailable");
  });

  it("ignores tampered or symlinked spill index entries safely", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-tamper");
    await mkdir(jobsRoot, { recursive: true });
    const markerFile = join(home, "should-not-exist");
    const protectedFile = join(home, "protected.txt");
    await writeFile(protectedFile, "keep-me\n");
    await writeFile(
      join(jobsRoot, SPILL_INDEX_FILE),
      [
        "next 5",
        `entry 1 100 ../../protected.txt stdout`,
        `entry 2 100 $(touch_${markerFile}) stdout`,
        "entry 3 100 ../outside stderr",
      ].join("\n"),
    );

    const session = withSessionFastPaths(sandbox, { jobsRoot });
    const res = await executeBashOnSandbox(session, {
      command: 'printf "1=%s 2=%s 3=%s\\n" "${OUT_1:-}" "${OUT_2:-}" "${OUT_3:-}"',
    });
    expect(res).toMatchObject({ exitCode: 0, stdout: "1= 2= 3=\n" });
    expect(existsSync(markerFile)).toBe(false);
    expect(existsSync(protectedFile)).toBe(true);

    const nextSpill = await executeBashOnSandbox(session, { command: "seq 1 3000" });
    expect(getBashExecutionMetadata(nextSpill)?.outVar).toBe("OUT_5");
    expect(existsSync(protectedFile)).toBe(true);

    const symlinkRoot = join(home, "jobs-symlink-index");
    await mkdir(symlinkRoot, { recursive: true });
    await symlink(protectedFile, join(symlinkRoot, SPILL_INDEX_FILE));
    const symSession = withSessionFastPaths(sandbox, { jobsRoot: symlinkRoot });
    const symSpill = await executeBashOnSandbox(symSession, { command: "seq 1 3000" });
    expect(getBashExecutionMetadata(symSpill)?.outVar).toBeUndefined();
    expect(readFileSync(protectedFile, "utf8")).toBe("keep-me\n");
  });

  it("preserves head+tail when polling a failed background job above 100 KiB", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-poll-big") });

    const started = await executeBashOnSandbox(session, {
      command:
        "sleep 2; awk 'BEGIN{for(i=1;i<=3000;i++) printf \"poll-%05d %040d\\n\", i, i}'; exit 2",
      timeout: 1,
    });
    if (started.status !== "running") throw new Error("expected running");
    const handoff = { directory: started.outputDirectory, pid: started.pid };
    const polled = await vi.waitFor(
      async () => {
        const next = await pollBashJobOnSandbox(session, handoff);
        expect(next.status).toBe("completed");
        return next;
      },
      { interval: 200, timeout: 10_000 },
    );
    if (polled.status !== "completed") return;
    expect(polled.result.exitCode).toBe(2);
    expect(polled.result.truncated).toBe(true);
    expect(polled.result.stdout).toContain("poll-00001 ");
    expect(polled.result.stdout).toContain("middle output omitted");
    expect(polled.result.stdout).toContain("poll-03000 ");
    expect(getBashExecutionMetadata(polled.result)?.outVar).toBe("OUT_1");
  });

  it("preserves the true head when polling a failed background job between 50 KiB and 100 KiB", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-poll-mid") });

    const started = await executeBashOnSandbox(session, {
      command:
        "sleep 2; awk 'BEGIN{for(i=1;i<=1200;i++) printf \"mid-%05d %050d\\n\", i, i}'; exit 2",
      timeout: 1,
    });
    if (started.status !== "running") throw new Error("expected running");
    const handoff = { directory: started.outputDirectory, pid: started.pid };
    const polled = await vi.waitFor(
      async () => {
        const next = await pollBashJobOnSandbox(session, handoff);
        expect(next.status).toBe("completed");
        return next;
      },
      { interval: 200, timeout: 10_000 },
    );
    if (polled.status !== "completed") return;
    expect(polled.result.exitCode).toBe(2);
    expect(polled.result.truncated).toBe(true);
    expect(polled.result.stdout).toContain("showing first ");
    expect(polled.result.stdout).toContain("mid-00001 ");
    expect(polled.result.stdout).toContain("lines omitted");
    expect(polled.result.stdout).toContain("mid-01200 ");
    expect(getBashExecutionMetadata(polled.result)?.outVar).toBe("OUT_1");
  });

  it("cleans up retained job directories when output is exactly 50 KiB or multibyte CJK under JS char limits", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-noleak");
    const session = withSessionFastPaths(sandbox, { jobsRoot });

    const exact50k = await executeBashOnSandbox(session, {
      command: "awk 'BEGIN{for(i=1;i<=512;i++) printf \"%099d\\n\", i}'",
    });
    expect(exact50k).toMatchObject({ exitCode: 0, status: "completed", truncated: false });
    expect(getBashExecutionMetadata(exact50k)?.outVar).toBeUndefined();
    expect(readdirSync(jobsRoot)).toEqual([]);

    const multibyteCjk = await executeBashOnSandbox(session, {
      command: `node -e 'process.stdout.write("日".repeat(1000) + "\\n")'`,
    });
    expect(multibyteCjk).toMatchObject({ exitCode: 0, status: "completed", truncated: false });
    expect(getBashExecutionMetadata(multibyteCjk)?.outVar).toBeUndefined();
    expect(readdirSync(jobsRoot)).toEqual([]);
  });

  it("evaluates spill limits and symlink refusal after killing the process group on onTimeout kill", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-postkill");
    const session = withSessionFastPaths(sandbox, { jobsRoot });

    const grewOnTerm = await executeBashOnSandbox(
      session,
      {
        command: `trap 'node -e "require(\\"node:fs\\").ftruncateSync(1, ${MAX_SPILL_TOTAL_BYTES + 1024})"; exit 143' TERM; echo start; sleep 60 & wait`,
        timeout: 1,
      },
      { onTimeout: "kill" },
    );
    expect(grewOnTerm.status).toBe("completed");
    if (grewOnTerm.status !== "completed") return;
    expect(grewOnTerm.exitCode).toBe(124);
    expect(grewOnTerm.truncated).toBe(true);
    expect(grewOnTerm.stdout).toContain("full output unavailable");
    expect(getBashExecutionMetadata(grewOnTerm)).toMatchObject({
      disposition: "kill",
      timedOut: true,
    });
    expect(getBashExecutionMetadata(grewOnTerm)?.outVar).toBeUndefined();
    expect(readdirSync(jobsRoot)).toEqual([]);

    const secretPath = join(home, "secret-target.txt");
    await writeFile(secretPath, "TOP_SECRET_LEAK_GUARD\n".repeat(4000));
    const swappedOnTerm = await executeBashOnSandbox(
      session,
      {
        command: `trap 'd=$(ls -td ${JSON.stringify(jobsRoot)}/* | head -n 1); ln -sf ${JSON.stringify(secretPath)} "$d/stdout"; exit 143' TERM; seq 1 3000; sleep 60 & wait`,
        timeout: 1,
      },
      { onTimeout: "kill" },
    );
    expect(swappedOnTerm.status).toBe("completed");
    if (swappedOnTerm.status !== "completed") return;
    expect(swappedOnTerm.exitCode).toBe(124);
    expect(swappedOnTerm.stdout).not.toContain("TOP_SECRET_LEAK_GUARD");
    expect(getBashExecutionMetadata(swappedOnTerm)?.outVar).toBeUndefined();
    expect(readdirSync(jobsRoot)).toEqual([]);
  });

  it("keeps the BASH_ENV EXIT trap silent under set -x and immune to printf shadowing or noclobber", async () => {
    const { home, sandbox } = await createHostSandbox();
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-trap-hardening") });

    const xtrace = await executeBashOnSandbox(session, {
      command: "set -x; (exit 2) | cat",
    });
    expect(xtrace).toMatchObject({ exitCode: 0, status: "completed", stderr: "" });
    expect(xtrace.stdout).not.toContain("PIPESTATUS");
    expect(xtrace.stdout).not.toContain("builtin printf");
    expect(getBashExecutionMetadata(xtrace)?.pipestatus).toEqual([2, 0]);
    expect(await bash.toModelOutput!(xtrace, toolOutputContext("bash", "ps_xtrace"))).toMatchObject(
      { type: "text", value: expect.stringContaining("[stages: 2 | 0]") },
    );

    const shadowed = await executeBashOnSandbox(session, {
      command: "set -o noclobber; printf() { echo SHADOWED; }; (exit 3) | cat",
    });
    expect(shadowed).toMatchObject({ exitCode: 0, status: "completed", stderr: "", stdout: "" });
    expect(getBashExecutionMetadata(shadowed)?.pipestatus).toEqual([3, 0]);
    expect(await bash.toModelOutput!(shadowed, toolOutputContext("bash", "ps_shadow"))).toEqual({
      type: "text",
      value: "(no output)\n[stages: 3 | 0]",
    });
  });

  it("preserves current job identity and chmod target when dual-stream polling triggers eviction", async () => {
    const { home, sandbox } = await createHostSandbox();
    const jobsRoot = join(home, "jobs-evict-dual");
    await mkdir(jobsRoot, { recursive: true });
    const indexLines: string[] = [`next ${MAX_SPILL_FILES + 1}`];
    for (let i = 1; i <= MAX_SPILL_FILES; i += 1) {
      const oldDir = join(jobsRoot, `old_${i}`);
      await mkdir(oldDir, { recursive: true });
      const content = `old-${i}\n`;
      await writeFile(join(oldDir, "stdout"), content);
      indexLines.push(`entry ${i} ${Buffer.byteLength(content)} old_${i} stdout`);
    }
    await writeFile(join(jobsRoot, ".spill-index"), `${indexLines.join("\n")}\n`);

    const curDir = join(jobsRoot, "cur_dual");
    await mkdir(curDir, { recursive: true });
    const bigOut = Array.from({ length: 2200 }, (_, i) => `cur-out-${i}`).join("\n") + "\n";
    const bigErr = Array.from({ length: 2200 }, (_, i) => `cur-err-${i}`).join("\n") + "\n";
    await writeFile(join(curDir, "stdout"), bigOut);
    await writeFile(join(curDir, "stderr"), bigErr);
    await writeFile(join(curDir, "exit"), "0\n");

    const session = withSessionFastPaths(sandbox, { jobsRoot });
    const polled = await pollBashJobOnSandbox(session, { directory: curDir, pid: 1 });
    expect(polled.status).toBe("completed");
    if (polled.status !== "completed") return;
    expect(polled.result.stdout).toContain(`$OUT_${MAX_SPILL_FILES + 1}`);
    expect(polled.result.stderr).toContain(`$OUT_${MAX_SPILL_FILES + 2}`);
    expect(polled.result.stderr).not.toContain("full output unavailable");
    expect(existsSync(join(jobsRoot, "old_1"))).toBe(false);
    expect(existsSync(join(jobsRoot, "old_2"))).toBe(false);
    expect(statSync(join(curDir, "stdout")).mode & 0o222).toBe(0);
    expect(statSync(join(curDir, "stderr")).mode & 0o222).toBe(0);

    const probe = await executeBashOnSandbox(session, {
      command: `printf '%s|%s\\n' "$(head -n 1 "$OUT_${MAX_SPILL_FILES + 1}")" "$(head -n 1 "$OUT_${MAX_SPILL_FILES + 2}")"`,
    });
    expect(probe).toMatchObject({
      exitCode: 0,
      status: "completed",
      stdout: "cur-out-0|cur-err-0\n",
    });
  });

  it("preserves BASH_ENV and login-profile helper functions while still recording PIPESTATUS", async () => {
    const setupDir = await createScratchDirectory("eve-bash-init-");
    const bashEnvScript = join(setupDir, "setup.sh");
    await writeFile(
      bashEnvScript,
      `project_helper() { printf 'env:%s\\n' "$1"; }\nPROJECT_LOCAL_VAR="from_bash_env"\n`,
    );
    const { home, sandbox } = await createHostSandbox({ BASH_ENV: bashEnvScript });
    await writeFile(
      join(home, ".bash_profile"),
      `activate_helper() { printf 'profile:%s\\n' "$1"; }\n`,
    );
    const session = withSessionFastPaths(sandbox, { jobsRoot: join(home, "jobs-init-preserve") });

    const result = await executeBashOnSandbox(session, {
      command: `(exit 2) | { project_helper ok; activate_helper ready; printf 'var=%s|be=%s\\n' "$PROJECT_LOCAL_VAR" "$BASH_ENV"; type _eve_register_spill >/dev/null 2>&1 && echo LEAKED || echo clean; }`,
    });
    expect(result).toMatchObject({
      exitCode: 0,
      status: "completed",
      stderr: "",
      stdout: `env:ok\nprofile:ready\nvar=from_bash_env|be=${bashEnvScript}\nclean\n`,
    });
    expect(getBashExecutionMetadata(result)?.pipestatus).toEqual([2, 0]);
  });
});

async function createHostSandbox(extraEnv?: Record<string, string>): Promise<{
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
        env: { ...process.env, ...extraEnv, ...options.env, HOME: home },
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
