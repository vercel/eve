import { HEX_COMMIT_SHA_RE } from "./goal-progress.ts";
import { GoalInputError } from "./input-error.ts";
import {
  assertGoalDeadlineNotExpired,
  clampTimeoutToDeadline,
  DEFAULT_SHELL_TIMEOUT_MS,
  extractJsonPointer,
  matchNormalizedProtectedPath,
  normalizeRepoPath,
  parseGoalDeadlineMs,
  validateProtectedPaths,
} from "./goal-tools-core.ts";
import { log } from "./log.ts";

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_CANCEL_GRACE_MS = 5_000;

export interface SandboxCommandRunner {
  run(options: {
    command: string;
    workingDirectory?: string;
    env?: Readonly<Record<string, string>>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface GitCheckSpec {
  id: string;
  command: string;
}

export interface GitCheckRunResult {
  id: string;
  exitCode: number;
  output: string;
}

export interface RunGitMeasurementOptions {
  runner: SandboxCommandRunner;
  cwd?: string;
  baseSha: string;
  headSha: string;
  setup?: readonly string[];
  metric?: { cmd: string; extract: string };
  checks?: readonly GitCheckSpec[];
  protectedPaths: readonly string[];
  gitTimeoutMs?: number;
  cmdTimeoutMs?: number;
  cancelGraceMs?: number;
  deadlineAt?: string | null;
  now?: () => number;
}

export interface RunGitMeasurementResult {
  baseSha: string;
  headSha: string;
  metric?: {
    baseValue: number;
    headValue: number;
    delta: number;
    baseOutput: string;
    headOutput: string;
  };
  checks: GitCheckRunResult[];
  changedFiles: string[];
}

export interface MeasureGitOptions {
  runner: SandboxCommandRunner;
  cwd?: string;
  baseSha: string;
  headSha: string;
  setup?: readonly string[];
  cmd: string;
  extract: string;
  protectedPaths: readonly string[];
  gitTimeoutMs?: number;
  cmdTimeoutMs?: number;
  cancelGraceMs?: number;
  deadlineAt?: string | null;
  now?: () => number;
}

export interface MeasureGitResult {
  baseSha: string;
  headSha: string;
  baseValue: number;
  headValue: number;
  delta: number;
  baseOutput: string;
  headOutput: string;
  changedFiles: string[];
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

class CommandTimeoutError extends GoalInputError {
  readonly terminated: boolean;
  constructor(message: string, terminated: boolean) {
    super(message, 504);
    this.terminated = terminated;
  }
}

function abortPromise(
  signal: AbortSignal,
  onFire: () => void,
): { promise: Promise<void>; dispose: () => void } {
  let listener!: () => void;
  const promise = new Promise<void>((resolve) => {
    listener = () => {
      onFire();
      resolve();
    };
    if (signal.aborted) listener();
    else signal.addEventListener("abort", listener, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener("abort", listener) };
}

export async function runWithTimeout(
  runner: SandboxCommandRunner,
  command: string,
  cwd: string | undefined,
  timeoutMs: number,
  label: string,
  cancelGraceMs: number = DEFAULT_CANCEL_GRACE_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const controller = new AbortController();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const timeout = abortPromise(timeoutSignal, () => {
    controller.abort(new Error(`Command "${label}" timed out after ${timeoutMs}ms`));
  });
  let race:
    | { kind: "done"; value: { exitCode: number; stdout: string; stderr: string } }
    | { kind: "timed_out" };
  let running!: Promise<{ exitCode: number; stdout: string; stderr: string }>;
  try {
    const runRequest: {
      command: string;
      workingDirectory?: string;
      env?: Readonly<Record<string, string>>;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {
      command,
      signal: controller.signal,
      timeoutMs,
    };
    if (cwd) runRequest.workingDirectory = cwd;
    running = Promise.resolve().then(() => runner.run(runRequest));
    race = await Promise.race([
      running.then((value) => ({ kind: "done" as const, value })),
      timeout.promise.then(() => ({ kind: "timed_out" as const })),
    ]);
  } finally {
    timeout.dispose();
  }
  if (race.kind === "done") return race.value;

  log("goal.measure.command_timeout", { label, timeoutMs, cwd: cwd ?? "." });
  const graceSignal = AbortSignal.timeout(cancelGraceMs);
  const grace = abortPromise(graceSignal, () => {});
  let settled: "exited" | "rejected" | "expired";
  try {
    settled = await Promise.race([
      running.then(
        () => "exited" as const,
        () => "rejected" as const,
      ),
      grace.promise.then(() => "expired" as const),
    ]);
  } finally {
    grace.dispose();
  }
  if (settled === "exited") {
    throw new CommandTimeoutError(`Command "${label}" timed out after ${timeoutMs}ms.`, true);
  }
  if (settled === "rejected") {
    throw new CommandTimeoutError(
      `Command "${label}" timed out after ${timeoutMs}ms (runner rejected on abort without confirming process exit).`,
      false,
    );
  }
  void running.then(
    () => {},
    (lateErr) =>
      log("goal.measure.late_runner_error", {
        label,
        error: lateErr instanceof Error ? lateErr.message : String(lateErr),
      }),
  );
  throw new CommandTimeoutError(
    `Command "${label}" timed out after ${timeoutMs}ms and did not terminate within ${cancelGraceMs}ms grace.`,
    false,
  );
}

export async function runGit(
  runner: SandboxCommandRunner,
  cwd: string | undefined,
  args: string[],
  trim = true,
  timeoutMs: number = DEFAULT_GIT_TIMEOUT_MS,
  cancelGraceMs: number = DEFAULT_CANCEL_GRACE_MS,
): Promise<string> {
  const command = `git ${args.map(shellQuote).join(" ")}`;
  const res = await runWithTimeout(
    runner,
    command,
    cwd,
    timeoutMs,
    `git ${args.join(" ")}`,
    cancelGraceMs,
  );
  if (res.exitCode !== 0) {
    const stderr = res.stderr?.trim();
    throw new GoalInputError(`git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`, 400);
  }
  const stdout = res.stdout ?? "";
  return trim ? stdout.trim() : stdout;
}

async function runShell(
  runner: SandboxCommandRunner,
  cwd: string | undefined,
  command: string,
  timeoutMs: number = DEFAULT_SHELL_TIMEOUT_MS,
  cancelGraceMs: number = DEFAULT_CANCEL_GRACE_MS,
): Promise<string> {
  const res = await runWithTimeout(runner, command, cwd, timeoutMs, command, cancelGraceMs);
  if (res.exitCode !== 0) {
    const tail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(-1500);
    throw new GoalInputError(`Command "${command}" exited with ${res.exitCode}: ${tail}`, 400);
  }
  return (res.stdout ?? "").trim();
}

export async function runGitMeasurement(
  options: RunGitMeasurementOptions,
): Promise<RunGitMeasurementResult> {
  const { runner, cwd } = options;
  const gitTimeoutMs = options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const cmdTimeoutMs = options.cmdTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const now = options.now ?? Date.now;
  const deadlineMs = parseGoalDeadlineMs(options.deadlineAt);
  const budget = (requestedMs: number) =>
    clampTimeoutToDeadline(requestedMs, deadlineMs, now(), options.deadlineAt ?? undefined);
  const normalizedProtectedPaths = validateProtectedPaths(options.protectedPaths);
  const status = await runGit(
    runner,
    cwd,
    ["status", "--porcelain"],
    true,
    budget(gitTimeoutMs),
    cancelGraceMs,
  );
  if (status.length > 0) {
    throw new GoalInputError("Refusing to measure: working tree is dirty.", 400);
  }

  if (!HEX_COMMIT_SHA_RE.test(options.baseSha)) {
    throw new GoalInputError(
      `Refusing to measure: baseSha "${options.baseSha}" must be an immutable Git commit SHA, not a mutable ref.`,
      400,
    );
  }
  if (!HEX_COMMIT_SHA_RE.test(options.headSha)) {
    throw new GoalInputError(
      `Refusing to measure: headSha "${options.headSha}" must be an immutable Git commit SHA, not a mutable ref.`,
      400,
    );
  }

  const actualHead = (
    await runGit(
      runner,
      cwd,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      true,
      budget(gitTimeoutMs),
      cancelGraceMs,
    )
  ).toLowerCase();
  const resolvedExpectedHead = (
    await runGit(
      runner,
      cwd,
      ["rev-parse", "--verify", `${options.headSha}^{commit}`],
      true,
      budget(gitTimeoutMs),
      cancelGraceMs,
    )
  ).toLowerCase();
  if (!resolvedExpectedHead.startsWith(options.headSha.toLowerCase())) {
    throw new GoalInputError(
      `Refusing to measure: headSha "${options.headSha}" resolved to commit ${resolvedExpectedHead} rather than matching an immutable commit SHA.`,
      400,
    );
  }
  if (actualHead !== resolvedExpectedHead) {
    throw new GoalInputError(
      `Refusing to measure: HEAD is ${actualHead}, expected ${resolvedExpectedHead}.`,
      400,
    );
  }

  const resolvedBase = (
    await runGit(
      runner,
      cwd,
      ["rev-parse", "--verify", `${options.baseSha}^{commit}`],
      true,
      budget(gitTimeoutMs),
      cancelGraceMs,
    )
  ).toLowerCase();
  if (!resolvedBase.startsWith(options.baseSha.toLowerCase())) {
    throw new GoalInputError(
      `Refusing to measure: baseSha "${options.baseSha}" resolved to commit ${resolvedBase} rather than matching an immutable commit SHA.`,
      400,
    );
  }
  const diffRaw = await runGit(
    runner,
    cwd,
    ["diff", "--no-renames", "--name-only", "-z", `${resolvedBase}..${actualHead}`],
    false,
    budget(gitTimeoutMs),
    cancelGraceMs,
  );
  const changedFiles = diffRaw ? diffRaw.split("\0").filter(Boolean) : [];
  const violated = changedFiles.filter((file) =>
    matchNormalizedProtectedPath(normalizeRepoPath(file), normalizedProtectedPaths),
  );
  if (violated.length > 0) {
    throw new GoalInputError(
      `Refusing to measure: diff touches protected path(s): ${violated.join(", ")}.`,
      400,
    );
  }

  const originalRef = await runGit(
    runner,
    cwd,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    true,
    budget(gitTimeoutMs),
    cancelGraceMs,
  );
  const restoreTarget = originalRef === "HEAD" ? actualHead : originalRef;

  let baseOutput = "";
  let headOutput = "";
  const checkResults: GitCheckRunResult[] = [];
  let hasPrimaryError = false;
  let skipRestoreDueToUnterminated = false;
  let checkedOutHead = false;
  try {
    if (options.metric) {
      await runGit(
        runner,
        cwd,
        ["checkout", "--quiet", resolvedBase],
        true,
        budget(gitTimeoutMs),
        cancelGraceMs,
      );
      for (const step of options.setup ?? []) {
        await runShell(runner, cwd, step, budget(cmdTimeoutMs), cancelGraceMs);
      }
      baseOutput = await runShell(
        runner,
        cwd,
        options.metric.cmd,
        budget(cmdTimeoutMs),
        cancelGraceMs,
      );

      await runGit(
        runner,
        cwd,
        ["checkout", "--quiet", actualHead],
        true,
        budget(gitTimeoutMs),
        cancelGraceMs,
      );
      for (const step of options.setup ?? []) {
        await runShell(runner, cwd, step, budget(cmdTimeoutMs), cancelGraceMs);
      }
      headOutput = await runShell(
        runner,
        cwd,
        options.metric.cmd,
        budget(cmdTimeoutMs),
        cancelGraceMs,
      );
      checkedOutHead = true;
    }

    if (options.checks && options.checks.length > 0) {
      if (!checkedOutHead) {
        await runGit(
          runner,
          cwd,
          ["checkout", "--quiet", actualHead],
          true,
          budget(gitTimeoutMs),
          cancelGraceMs,
        );
        for (const step of options.setup ?? []) {
          await runShell(runner, cwd, step, budget(cmdTimeoutMs), cancelGraceMs);
        }
        checkedOutHead = true;
      }
      for (const check of options.checks) {
        const res = await runWithTimeout(
          runner,
          check.command,
          cwd,
          budget(cmdTimeoutMs),
          `check:${check.id}`,
          cancelGraceMs,
        );
        const combined = [res.stdout ?? "", res.stderr ?? ""]
          .filter((s) => s.trim().length > 0)
          .join("\n")
          .trim();
        checkResults.push({ id: check.id, exitCode: res.exitCode, output: combined });
      }
    }

    if (!checkedOutHead && (options.setup?.length ?? 0) > 0) {
      await runGit(
        runner,
        cwd,
        ["checkout", "--quiet", actualHead],
        true,
        budget(gitTimeoutMs),
        cancelGraceMs,
      );
      for (const step of options.setup ?? []) {
        await runShell(runner, cwd, step, budget(cmdTimeoutMs), cancelGraceMs);
      }
      checkedOutHead = true;
    }
  } catch (err) {
    hasPrimaryError = true;
    if (err instanceof CommandTimeoutError && !err.terminated) skipRestoreDueToUnterminated = true;
    throw err;
  } finally {
    if (skipRestoreDueToUnterminated) {
      log("goal.measure.restore_skipped_unterminated", { cwd: cwd ?? ".", restoreTarget });
    } else
      try {
        await runGit(
          runner,
          cwd,
          ["checkout", "--quiet", restoreTarget],
          true,
          gitTimeoutMs,
          cancelGraceMs,
        );
      } catch (restoreErr) {
        const restoreMsg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
        log("goal.measure.restore_failed", {
          cwd: cwd ?? ".",
          restoreTarget,
          error: restoreMsg,
          maskedByPrimary: hasPrimaryError,
        });
        if (!hasPrimaryError) {
          throw new GoalInputError(
            `Measurement succeeded, but failed to restore git checkout to "${restoreTarget}": ${restoreMsg}`,
            500,
          );
        }
      }
  }

  assertGoalDeadlineNotExpired(options.deadlineAt, now());

  let metricResult: RunGitMeasurementResult["metric"];
  if (options.metric) {
    const baseValue = extractJsonPointer(baseOutput, options.metric.extract);
    const headValue = extractJsonPointer(headOutput, options.metric.extract);
    const delta = headValue - baseValue;
    metricResult = { baseValue, headValue, delta, baseOutput, headOutput };
  }

  const result: RunGitMeasurementResult = {
    baseSha: resolvedBase,
    headSha: actualHead,
    checks: checkResults,
    changedFiles,
  };
  if (metricResult) result.metric = metricResult;
  return result;
}

export async function measureGitExperiment(options: MeasureGitOptions): Promise<MeasureGitResult> {
  const result = await runGitMeasurement({
    runner: options.runner,
    cwd: options.cwd,
    baseSha: options.baseSha,
    headSha: options.headSha,
    setup: options.setup,
    metric: { cmd: options.cmd, extract: options.extract },
    protectedPaths: options.protectedPaths,
    gitTimeoutMs: options.gitTimeoutMs,
    cmdTimeoutMs: options.cmdTimeoutMs,
    cancelGraceMs: options.cancelGraceMs,
    deadlineAt: options.deadlineAt,
    now: options.now,
  });
  const metric = result.metric!;
  return {
    baseSha: result.baseSha,
    headSha: result.headSha,
    baseValue: metric.baseValue,
    headValue: metric.headValue,
    delta: metric.delta,
    baseOutput: metric.baseOutput,
    headOutput: metric.headOutput,
    changedFiles: result.changedFiles,
  };
}
