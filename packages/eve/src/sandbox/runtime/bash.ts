import { randomUUID } from "node:crypto";

import type { SandboxSession } from "#shared/sandbox-session.js";
import {
  getSessionJobsRoot,
  runInternalCommand,
  sessionSupportsBackgroundJobs,
  spawnBoundedCommand,
} from "#sandbox/runtime/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";
import {
  capLineLength,
  resolveOutputTruncationBudget,
  truncateTail,
  type OutputTruncationBudget,
  type ResolvedOutputTruncationBudget,
} from "#sandbox/runtime/truncate-output.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { TASK_CANCEL_TOOL_NAME } from "#protocol/task-tools.js";

export const BASH_YIELD_SECONDS = 120;
export const BASH_MAX_YIELD_SECONDS = 120;

export function resolveBashYieldSeconds(yieldSeconds: number | undefined): number {
  if (yieldSeconds === undefined || !Number.isFinite(yieldSeconds)) {
    return BASH_YIELD_SECONDS;
  }
  return Math.min(Math.max(yieldSeconds, 1), BASH_MAX_YIELD_SECONDS);
}

const JOB_ROOT = "/tmp/.eve/jobs";
const MAX_LOG_COMMAND_LENGTH = 240;
const BASH_INTERNAL_OUTPUT_OVERHEAD_BYTES = 8 * 1024;
const MAX_BASH_CONTROL_OUTPUT_BYTES = 4 * 1024;
const FALLBACK_KILL_GRACE_MS = 500;
const FALLBACK_FINISH_GRACE_MS = 2_000;

function buildMeasureStream(budget: ResolvedOutputTruncationBudget): string {
  return `_eve_keep=0
_eve_measure_stream() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ] || return 1
  _eve_bytes=$(wc -c 2>/dev/null < "$1") || { _eve_bytes=0; _eve_keep=1; }
  if [ "$_eve_bytes" -ge ${budget.maxBytes} ]; then
    _eve_keep=1
  elif [ "$_eve_keep" -eq 0 ] && [ "$_eve_bytes" -gt ${Math.min(budget.maxLines, budget.maxLineLength)} ]; then
    LC_ALL=C awk 'NR > ${budget.maxLines} || length($0) > ${budget.maxLineLength} { exit 1 }' 2>/dev/null < "$1" || _eve_keep=1
  fi
}`;
}

function buildLauncher(budget: ResolvedOutputTruncationBudget): string {
  return `_eve_d=$1 _eve_cmd=$2 _eve_retained=$3
shift 3
mkdir -p "$_eve_d" 2>/dev/null || { unset _eve_retained; eval "$_eve_cmd"; exit; }
trap 'exit 0' USR1
echo "\${BASHPID:-$$}" > "$_eve_d/launcher"
set -m
(
  trap : TERM INT
  (unset _eve_d _eve_retained; eval "$_eve_cmd") > "$_eve_d/stdout" 2> "$_eve_d/stderr"
  code=$?
  echo "$code" > "$_eve_d/exit.tmp" && mv -f "$_eve_d/exit.tmp" "$_eve_d/exit"
  exit "$code"
) < /dev/null > /dev/null 2>&1 &
pid=$!
set +m
trap 'kill -TERM -- -"$pid" 2>/dev/null; sleep 0.1; kill -KILL -- -"$pid" 2>/dev/null; exit 143' TERM HUP
echo "$pid" > "$_eve_d/pid"
wait "$pid" 2> /dev/null
code=$?
trap - TERM HUP
mkdir "$_eve_d/claimed" 2> /dev/null || exit 0
${buildMeasureStream(budget)}
for _eve_s in stdout stderr; do
  if _eve_measure_stream "$_eve_d/$_eve_s"; then
    if [ "$_eve_bytes" -gt ${budget.maxBytes} ]; then
      if [ "$_eve_s" = stdout ]; then tail -c ${budget.maxBytes * 2} "$_eve_d/$_eve_s"; else tail -c ${budget.maxBytes * 2} "$_eve_d/$_eve_s" >&2; fi
    else
      if [ "$_eve_s" = stdout ]; then cat "$_eve_d/$_eve_s"; else cat "$_eve_d/$_eve_s" >&2; fi
    fi
  fi
done
if [ "$_eve_keep" -eq 0 ]; then
  rm -rf "$_eve_d"
else
  [ -f "$_eve_d/stdout" ] && [ ! -L "$_eve_d/stdout" ] && printf '%s' "$_eve_retained"
  [ -f "$_eve_d/stderr" ] && [ ! -L "$_eve_d/stderr" ] && printf '%s' "$_eve_retained" >&2
fi
exit "$code"`;
}

export interface BashInput {
  readonly command: string;
  readonly timeout?: number;
}

export interface BashExecutionOptions {
  readonly abortSignal?: AbortSignal;
  readonly maxLineLength?: number;
  readonly maxOutputBytes?: number;
  readonly maxOutputLines?: number;
  readonly onTimeout?: "background" | "kill";
  readonly yieldSeconds?: number;
  readonly yieldSignal?: AbortSignal;
}

interface BashStreams {
  readonly stderr: string;
  readonly stdout: string;
  readonly truncated: boolean;
}

export type BashCompletedResult = BashStreams & {
  readonly status: "completed";
  readonly exitCode: number;
};

type BashRunningResult = BashStreams & {
  readonly status: "running";
  readonly pid: number;
  readonly outputDirectory: string;
  readonly message: string;
  readonly yieldedBySignal?: true;
};

type BashResult = BashCompletedResult | BashRunningResult;

export interface BashJobHandoff {
  readonly directory: string;
  readonly pid: number;
}

interface BoundedTail {
  readonly overflowed: boolean;
  readonly text: string;
  readonly fileRetained?: boolean;
}

export function isBashJobHandoff(value: unknown): value is BashJobHandoff {
  if (typeof value !== "object" || value === null) return false;
  const directory = Reflect.get(value, "directory");
  const pid = Reflect.get(value, "pid");
  return typeof directory === "string" && directory.length > 0 && Number.isInteger(pid) && pid > 0;
}

export async function executeBashOnSandbox(
  sandbox: SandboxSession,
  args: BashInput,
  options: BashExecutionOptions = {},
): Promise<BashResult> {
  const command = formatCommand(args.command);
  logDevelopmentSandboxCommand(`eve: starting sandbox command: ${command}`);
  const waitSeconds = resolveBashWaitSeconds(args.timeout, options.yieldSeconds);
  const budget = resolveBashBudget(options);
  const result = await withDevelopmentSandboxProgress(command, () =>
    runCommand(
      sandbox,
      args.command,
      waitSeconds,
      options.abortSignal,
      options.onTimeout,
      options.yieldSignal,
      budget,
    ),
  );
  logDevelopmentSandboxCommand(
    result.status === "running"
      ? `eve: sandbox command still running as pid ${result.pid}: ${command}`
      : `eve: sandbox command finished (exit ${result.exitCode}): ${command}`,
  );
  return result;
}

function resolveBashBudget(
  options?: Pick<BashExecutionOptions, "maxLineLength" | "maxOutputBytes" | "maxOutputLines">,
): ResolvedOutputTruncationBudget {
  return resolveOutputTruncationBudget({
    maxBytes: options?.maxOutputBytes,
    maxLineLength: options?.maxLineLength,
    maxLines: options?.maxOutputLines,
  });
}

export function resolveBashWaitSeconds(
  timeout: number | undefined,
  yieldSeconds: number | undefined,
): number {
  const defaultWait = resolveBashYieldSeconds(yieldSeconds);
  if (timeout === undefined || !Number.isFinite(timeout) || timeout > BASH_MAX_YIELD_SECONDS) {
    return defaultWait;
  }
  return Math.max(timeout, 1);
}

export function formatBashPromotionPreview(result: BashRunningResult, waitSeconds: number): string {
  const streams = [result.stdout, result.stderr && `[stderr]\n${result.stderr}`]
    .filter((stream) => stream.length > 0)
    .map((stream) => (stream.endsWith("\n") ? stream : `${stream}\n`))
    .join("\n");
  return (
    `${streams}` +
    `Still running after ${waitSeconds}s (pid ${result.pid}, output in ${result.outputDirectory}). ` +
    `Stop it with ${TASK_CANCEL_TOOL_NAME} if it appears hung.`
  );
}

function assertValidPid(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new RangeError(`Expected a positive integer process group id, received ${String(pid)}.`);
  }
  return String(pid);
}

const killProcessGroupShell = (pid: string): string =>
  `kill -TERM -- -${pid} 2>/dev/null; sleep 0.2; kill -KILL -- -${pid} 2>/dev/null`;

const appendLine = (base: string, line: string): string =>
  `${base}${base && !base.endsWith("\n") ? "\n" : ""}${line}\n`;

const byteTail = (text: string, totalBytes: number): BoundedTail => ({
  overflowed: totalBytes > Buffer.byteLength(text),
  text,
});

function buildStreamReadCommands(
  marker: string,
  quotedDir: string,
  codeExpr: string,
  budget: ResolvedOutputTruncationBudget,
): string[] {
  return [
    buildMeasureStream(budget),
    `out_bytes=0; err_bytes=0`,
    `_eve_measure_stream stdout && out_bytes=$_eve_bytes`,
    `_eve_measure_stream stderr && err_bytes=$_eve_bytes`,
    `printf '%s done %s %d %d %s\\n' ${marker} ${codeExpr} "$out_bytes" "$err_bytes" "$_eve_keep"`,
    `[ -f stdout ] && [ ! -L stdout ] && tail -c ${budget.maxBytes} stdout 2>/dev/null`,
    `[ -f stderr ] && [ ! -L stderr ] && tail -c ${budget.maxBytes} stderr >&2 2>/dev/null`,
    `[ "$_eve_keep" -eq 0 ] && rm -rf ${quotedDir}`,
  ];
}

function parseReadStreamsOutput(
  raw: { readonly stdout: string; readonly stderr: string },
  marker: string,
  directory: string,
  budget: ResolvedOutputTruncationBudget,
): { readonly exitCode: number; readonly streams: BashStreams } | undefined {
  const match = new RegExp(`(?:^|\\n)${marker} done (\\d+) (\\d+) (\\d+) (\\d+)\\n`).exec(
    raw.stdout,
  );
  if (match === null) return undefined;
  const rawCode = Number(match[1]);
  const exitCode = Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 255 ? rawCode : 1;
  const stdoutText = raw.stdout.slice(match.index + match[0].length);
  return {
    exitCode,
    streams: formatStreams(
      {
        stderr: byteTail(raw.stderr, Number(match[3])),
        stdout: byteTail(stdoutText, Number(match[2])),
      },
      budget,
      match[4] === "1" ? directory : undefined,
    ),
  };
}

export async function pollBashJobOnSandbox(
  sandbox: SandboxSession,
  handoff: BashJobHandoff,
  outputBudget?: OutputTruncationBudget,
): Promise<
  | { readonly status: "running" }
  | { readonly result: BashCompletedResult; readonly status: "completed" }
> {
  const budget = resolveOutputTruncationBudget(outputBudget);
  const pid = assertValidPid(handoff.pid);
  const marker = `eve-bash-poll:${randomUUID().slice(0, 8)}`;
  const quoted = shellQuote(handoff.directory);
  const raw = await runInternalCommand(sandbox, {
    command: [
      `cd ${quoted} 2>/dev/null || exit 0`,
      `if { [ ! -f exit ] || [ -L exit ] || [ ! -s exit ]; } && kill -0 -- -${pid} 2>/dev/null; then printf '%s running\\n' ${marker}; exit 0; fi`,
      `_nl='\n'`,
      `code=1`,
      `if [ -f exit ] && [ ! -L exit ]; then`,
      `  raw_len="$(($(head -c 8 exit 2>/dev/null | wc -c)))"`,
      `  if [ "$raw_len" -ge 1 ] && [ "$raw_len" -le 4 ]; then`,
      `    raw_exit="$(head -c 4 exit 2>/dev/null | tr '\\0' '?'; printf .)"`,
      `    raw_exit="\${raw_exit%.}"`,
      `    case "$raw_exit" in *"$_nl") raw_exit="\${raw_exit%?}" ;; esac`,
      `    case "$raw_exit" in 0|[1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5]) code="$raw_exit" ;; esac`,
      `  fi`,
      `fi`,
      ...buildStreamReadCommands(marker, quoted, '"$code"', budget),
    ].join("\n"),
    maxOutputBytes: budget.maxBytes + BASH_INTERNAL_OUTPUT_OVERHEAD_BYTES,
  });
  if (new RegExp(`(?:^|\\n)${marker} running(?:\\n|$)`).test(raw.stdout)) {
    return { status: "running" };
  }
  const parsed = parseReadStreamsOutput(raw, marker, handoff.directory, budget);
  if (parsed === undefined) {
    return {
      result: {
        exitCode: 1,
        status: "completed",
        stderr: `Process group ${handoff.pid} exited without an exit code.\n`,
        stdout: "",
        truncated: false,
      },
      status: "completed",
    };
  }
  return {
    result: { ...parsed.streams, exitCode: parsed.exitCode, status: "completed" },
    status: "completed",
  };
}

export async function cancelBashJobOnSandbox(
  sandbox: SandboxSession,
  handoff: BashJobHandoff,
  options: { readonly keepOutputDirectory?: boolean } = {},
): Promise<void> {
  const pid = assertValidPid(handoff.pid);
  const remove =
    options.keepOutputDirectory === true ? "" : `; rm -rf ${shellQuote(handoff.directory)}`;
  try {
    await runInternalCommand(
      sandbox,
      Object.assign(
        {
          command: `${killProcessGroupShell(pid)}${remove}`,
          maxOutputBytes: MAX_BASH_CONTROL_OUTPUT_BYTES,
        },
        { [Symbol.for("eve.sandbox.cleanup")]: true },
      ),
    );
  } catch {}
}

export async function timeoutBashJobOnSandbox(
  sandbox: SandboxSession,
  handoff: BashJobHandoff,
  message: string,
  outputBudget?: OutputTruncationBudget,
): Promise<BashCompletedResult> {
  const budget = resolveOutputTruncationBudget(outputBudget);
  const pid = assertValidPid(handoff.pid);
  const marker = `eve-bash-timeout:${randomUUID().slice(0, 8)}`;
  const quoted = shellQuote(handoff.directory);
  try {
    const raw = await runInternalCommand(sandbox, {
      command: [
        killProcessGroupShell(pid),
        `cd ${quoted} 2>/dev/null || exit 0`,
        ...buildStreamReadCommands(marker, quoted, "124", budget),
      ].join("\n"),
      maxOutputBytes: budget.maxBytes + BASH_INTERNAL_OUTPUT_OVERHEAD_BYTES,
    });
    const parsed = parseReadStreamsOutput(raw, marker, handoff.directory, budget);
    if (parsed !== undefined) {
      return {
        exitCode: 124,
        status: "completed",
        stderr: appendLine(parsed.streams.stderr, message),
        stdout: parsed.streams.stdout,
        truncated: parsed.streams.truncated,
      };
    }
  } catch {}
  return {
    exitCode: 124,
    status: "completed",
    stderr: `${message}\n`,
    stdout: "",
    truncated: false,
  };
}

async function runCommand(
  sandbox: SandboxSession,
  command: string,
  waitSeconds: number,
  signal: AbortSignal | undefined,
  onTimeout: "background" | "kill" = "background",
  yieldSignal?: AbortSignal,
  budget: ResolvedOutputTruncationBudget = resolveOutputTruncationBudget(),
): Promise<BashResult> {
  signal?.throwIfAborted();
  const id = randomUUID();
  const jobId = id.slice(0, 8);
  const retainedMarker = `eve-bash-retained:${id}`;
  const directory = `${getSessionJobsRoot(sandbox) ?? JOB_ROOT}/${jobId}`;
  const supportsBackground = sessionSupportsBackgroundJobs(sandbox);
  const controller = new AbortController();
  const cancel = () => {
    controller.abort(signal?.reason);
    if (!supportsBackground) return;
    const quotedDir = shellQuote(directory);
    void Promise.resolve(
      runInternalCommand(sandbox, {
        command:
          `p="$(head -c 16 ${quotedDir}/pid 2>/dev/null)"; ` +
          `case "$p" in ''|*[!0-9]*) ;; *) kill -TERM -- -"$p" 2>/dev/null; sleep 0.2; kill -KILL -- -"$p" 2>/dev/null ;; esac; ` +
          `rm -rf ${quotedDir}`,
        maxOutputBytes: MAX_BASH_CONTROL_OUTPUT_BYTES,
      }),
    ).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const child = await spawnBoundedCommand(sandbox, {
      signal: controller.signal,
      command: supportsBackground
        ? launchCommand(command, directory, retainedMarker, budget)
        : command,
    });
    const finished = Promise.all([
      readTail(child.stdout, retainedMarker, budget),
      readTail(child.stderr, retainedMarker, budget),
      child.wait(),
    ]).then(([stdout, stderr, waitResult]) => ({
      exitCode: waitResult.exitCode,
      stderr: withOmittedBytes(stderr, waitResult.stderrOmittedBytes),
      stdout: withOmittedBytes(stdout, waitResult.stdoutOmittedBytes),
    }));
    const startedAt = Date.now();
    const waited = await waitUpToOrYield(
      finished,
      waitSeconds * 1000,
      supportsBackground ? yieldSignal : undefined,
    );
    if (waited.kind === "done") return completed(directory, waited.value, budget);
    let yielded = waited.kind === "yielded";
    let running = supportsBackground
      ? await claimRunningJob(sandbox, directory, jobId, waitSeconds, budget)
      : undefined;
    if (running === undefined && yielded) {
      const remainingMs = Math.max(0, waitSeconds * 1000 - (Date.now() - startedAt));
      const finishedAfterYield = await waitUpTo(finished, remainingMs);
      if (finishedAfterYield !== undefined) {
        return completed(directory, finishedAfterYield, budget);
      }
      yielded = false;
      running = await claimRunningJob(sandbox, directory, jobId, waitSeconds, budget);
    }
    if (running === undefined) {
      const raced = await waitUpTo(finished, FALLBACK_FINISH_GRACE_MS);
      if (raced !== undefined) return completed(directory, raced, budget);
      const settled = finished.catch(() => undefined);
      await Promise.resolve(child.kill()).catch(() => {});
      let aborted = await waitUpTo(settled, FALLBACK_KILL_GRACE_MS);
      if (aborted === undefined) {
        controller.abort();
        aborted = await waitUpTo(settled, FALLBACK_FINISH_GRACE_MS);
      }
      if (signal?.aborted) throw signal.reason;
      const timeoutMsg = `Command timed out after ${waitSeconds} seconds.`;
      if (aborted !== undefined) {
        return {
          ...formatStreams(
            {
              stderr: {
                overflowed: aborted.stderr.overflowed,
                text: appendLine(aborted.stderr.text, timeoutMsg),
              },
              stdout: aborted.stdout,
            },
            budget,
          ),
          exitCode: aborted.exitCode !== 0 ? aborted.exitCode : 124,
          status: "completed",
        };
      }
      return {
        exitCode: 124,
        status: "completed",
        stderr: `${timeoutMsg}\n`,
        stdout: "",
        truncated: false,
      };
    }
    void finished.catch(() => {});
    if (!yielded && onTimeout === "kill") {
      await cancelBashJobOnSandbox(
        sandbox,
        { directory: running.outputDirectory, pid: running.pid },
        { keepOutputDirectory: running.truncated },
      );
      return {
        exitCode: 124,
        status: "completed",
        stderr: appendLine(
          running.stderr,
          `Command timed out after ${waitSeconds} seconds and was killed.`,
        ),
        stdout: running.stdout,
        truncated: running.truncated,
      };
    }
    return yielded ? { ...running, yieldedBySignal: true } : running;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function withOmittedBytes(tail: BoundedTail, omittedBytes: number | undefined): BoundedTail {
  if (omittedBytes === undefined || !Number.isFinite(omittedBytes) || omittedBytes <= 0) {
    return tail;
  }
  return { ...tail, overflowed: true };
}

function launchCommand(
  command: string,
  directory: string,
  retainedMarker: string,
  budget: ResolvedOutputTruncationBudget,
): string {
  return [
    `if command -v bash >/dev/null 2>&1 && kill -0 "$$" 2>/dev/null; then`,
    `  set -- ${shellQuote(directory)} ${shellQuote(command)} ${shellQuote(retainedMarker)}`,
    `  eval ${shellQuote(buildLauncher(budget))}`,
    `fi`,
    `eval ${shellQuote(command)}`,
  ].join("\n");
}

async function claimRunningJob(
  sandbox: SandboxSession,
  directory: string,
  jobId: string,
  waitSeconds: number,
  budget: ResolvedOutputTruncationBudget,
): Promise<BashRunningResult | undefined> {
  const marker = `eve-bash:${jobId}`;
  const raw = await runInternalCommand(sandbox, {
    command: [
      `cd ${shellQuote(directory)} 2>/dev/null || exit 0`,
      `i=0; while [ "$i" -lt 20 ] && { [ ! -s pid ] || [ ! -f stdout ] || [ ! -f stderr ]; }; do sleep 0.025; i=$((i+1)); done`,
      `[ -f pid ] && [ ! -L pid ] && [ -s pid ] && [ -f stdout ] && [ ! -L stdout ] && [ -f stderr ] && [ ! -L stderr ] && mkdir claimed 2>/dev/null || exit 0`,
      `launcher_pid="$(head -c 16 launcher 2>/dev/null)"`,
      `case "$launcher_pid" in ''|*[!0-9]*) ;; *) kill -USR1 "$launcher_pid" 2>/dev/null ;; esac`,
      `job_pid="$(head -c 16 pid 2>/dev/null)"`,
      `case "$job_pid" in ''|*[!0-9]*) exit 0 ;; esac`,
      `printf '%s %s %s %s\\n' ${marker} "$job_pid" "$(($(wc -c < stdout)))" "$(($(wc -c < stderr)))"`,
      `tail -c ${budget.maxBytes} stdout`,
      `tail -c ${budget.maxBytes} stderr >&2`,
    ].join("\n"),
    maxOutputBytes: budget.maxBytes + BASH_INTERNAL_OUTPUT_OVERHEAD_BYTES,
  });
  const match = new RegExp(`(?:^|\\n)${marker} (\\d+) (\\d+) (\\d+)\\n`).exec(raw.stdout);
  if (match === null) return undefined;
  const pid = Number(match[1]);
  const stdout = raw.stdout.slice(match.index + match[0].length);
  return {
    ...formatStreams(
      {
        stderr: byteTail(raw.stderr, Number(match[3])),
        stdout: byteTail(stdout, Number(match[2])),
      },
      budget,
      directory,
    ),
    message:
      `The command is still running after ${waitSeconds} seconds as process group ${pid}; this result includes its output so far. ` +
      `It keeps writing to ${directory}/stdout and ${directory}/stderr, and writes its exit code to ${directory}/exit when it finishes. ` +
      `Check on it with later commands such as \`tail ${directory}/stdout\` or \`cat ${directory}/exit\`, and stop it with \`kill -- -${pid}\`. ` +
      `If the command appears hung or unintended, stop it right away with \`kill -- -${pid}\` so it does not consume resources or hold locks. ` +
      `To wait for it in one call instead of polling, run \`while [ ! -e ${directory}/exit ] && kill -0 -- -${pid} 2>/dev/null; do sleep 1; done; cat ${directory}/exit 2>/dev/null || echo "process group ${pid} exited without an exit code"\` with a \`timeout\` of up to ${BASH_MAX_YIELD_SECONDS} seconds.`,
    outputDirectory: directory,
    pid,
    status: "running",
  };
}

async function readTail(
  stream: ReadableStream<Uint8Array>,
  retainedMarker: string,
  budget: ResolvedOutputTruncationBudget,
): Promise<BoundedTail> {
  const decoder = new TextDecoder();
  const lines: { readonly text: string; readonly bytes: number }[] = [];
  let first = 0;
  let keptBytes = 0;
  let current = "";
  let overflowed = false;
  const append = (text: string) => {
    if (current.length <= budget.maxLineLength) {
      current += text.slice(0, budget.maxLineLength + 1 - current.length);
    }
  };
  const finishLine = () => {
    const bytes = Buffer.byteLength(capLineLength(current, budget.maxLineLength)) + 1;
    lines.push({ bytes, text: current });
    keptBytes += bytes;
    current = "";
    while (
      keptBytes - lines[first]!.bytes > budget.maxBytes ||
      lines.length - first > budget.maxLines
    ) {
      keptBytes -= lines[first]!.bytes;
      first++;
      overflowed = true;
    }
    if (first > lines.length - first) {
      lines.splice(0, first);
      first = 0;
    }
  };
  const decode = (text: string) => {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      append(text.slice(start, end));
      finishLine();
      start = end + 1;
    }
    append(text.slice(start));
  };
  let trailer = "";
  for await (const chunk of stream) {
    const text = trailer + decoder.decode(chunk, { stream: true });
    const split = Math.max(0, text.length - retainedMarker.length);
    decode(text.slice(0, split));
    trailer = text.slice(split);
  }
  trailer += decoder.decode();
  const fileRetained = trailer.endsWith(retainedMarker);
  decode(fileRetained ? trailer.slice(0, -retainedMarker.length) : trailer);
  return {
    fileRetained,
    overflowed,
    text: [...lines.slice(first).map((line) => line.text), current].join("\n"),
  };
}

async function waitUpToOrYield<T>(
  promise: Promise<T>,
  ms: number,
  yieldSignal?: AbortSignal,
): Promise<
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "timeout" }
  | { readonly kind: "yielded" }
> {
  if (yieldSignal?.aborted) {
    promise.catch(() => {});
    return { kind: "yielded" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onYield: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      promise.then(
        (value) => resolve({ kind: "done", value }),
        (error) => reject(error),
      );
      timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
      if (yieldSignal !== undefined) {
        onYield = () => resolve({ kind: "yielded" });
        yieldSignal.addEventListener("abort", onYield, { once: true });
      }
    });
  } finally {
    clearTimeout(timer);
    if (onYield !== undefined) yieldSignal?.removeEventListener("abort", onYield);
  }
}

async function waitUpTo<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function completed(
  directory: string,
  done: { readonly exitCode: number; readonly stderr: BoundedTail; readonly stdout: BoundedTail },
  budget: ResolvedOutputTruncationBudget,
): BashCompletedResult {
  return {
    ...formatStreams(done, budget, directory),
    exitCode: done.exitCode,
    status: "completed",
  };
}

function formatStreams(
  streams: { readonly stderr: BoundedTail; readonly stdout: BoundedTail },
  budget: ResolvedOutputTruncationBudget,
  outputDirectory?: string,
): BashStreams {
  const stdout = formatStream("stdout", streams.stdout, budget, outputDirectory);
  const stderr = formatStream("stderr", streams.stderr, budget, outputDirectory);
  return {
    stderr: stderr.output,
    stdout: stdout.output,
    truncated: stdout.truncated || stderr.truncated,
  };
}

function formatStream(
  name: "stderr" | "stdout",
  tail: BoundedTail,
  budget: ResolvedOutputTruncationBudget,
  outputDirectory: string | undefined,
): { readonly output: string; readonly truncated: boolean } {
  const result = truncateTail(tail.text, budget);
  const rest =
    outputDirectory === undefined || tail.fileRetained === false
      ? ""
      : `; full output: ${outputDirectory}/${name}`;
  if (!tail.overflowed && !result.truncated) {
    const note =
      result.lineTruncated && rest !== ""
        ? `[${name} truncated: line exceeded ${budget.maxLineLength} chars${rest}]\n`
        : "";
    return { output: note + result.output, truncated: result.lineTruncated };
  }
  return {
    output: `[${name} truncated: showing last ${result.outputLines} lines${rest}]\n${result.output}`,
    truncated: true,
  };
}

async function withDevelopmentSandboxProgress<T>(
  command: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!isEveDevEnvironment()) return await run();
  const startedAt = Date.now();
  const timer = setInterval(() => {
    logDevelopmentSandboxCommand(
      `eve: waiting for sandbox command (${Math.round((Date.now() - startedAt) / 1000)}s elapsed): ${command}`,
    );
  }, 5_000);
  timer.unref?.();
  try {
    return await run();
  } catch (error) {
    logDevelopmentSandboxCommand(`eve: sandbox command failed: ${command}`);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

function logDevelopmentSandboxCommand(message: string): void {
  if (isEveDevEnvironment()) console.log(message);
}

function formatCommand(command: string): string {
  const singleLine = command.replaceAll(/\s+/g, " ").trim();
  return singleLine.length <= MAX_LOG_COMMAND_LENGTH
    ? singleLine
    : `${singleLine.slice(0, MAX_LOG_COMMAND_LENGTH - 1)}…`;
}
