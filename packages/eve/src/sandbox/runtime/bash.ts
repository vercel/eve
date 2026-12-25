import { randomUUID } from "node:crypto";

import type { SandboxSession } from "#shared/sandbox-session.js";
import {
  getSessionIdentity,
  getSessionJobsRoot,
  runInternalCommand,
  spawnBoundedCommand,
} from "#sandbox/runtime/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";
import {
  capLineLength,
  formatHeadTailSlices,
  HEAD_OUTPUT_BYTES,
  HEAD_OUTPUT_LINES,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  TAIL_OUTPUT_BYTES,
  TAIL_OUTPUT_LINES,
  truncateHeadTail,
  truncateTail,
} from "#sandbox/runtime/truncate-output.js";
import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { TASK_CANCEL_TOOL_NAME } from "#protocol/task-tools.js";

export const BASH_YIELD_SECONDS = 120;
export const BASH_MAX_YIELD_SECONDS = 120;

export const MAX_SPILL_FILES = 32;
export const MAX_SPILL_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_SPILL_ENV_BYTES = 16 * 1024;

export function resolveBashYieldSeconds(yieldSeconds: number | undefined): number {
  if (yieldSeconds === undefined || !Number.isFinite(yieldSeconds)) {
    return BASH_YIELD_SECONDS;
  }
  return Math.min(Math.max(yieldSeconds, 1), BASH_MAX_YIELD_SECONDS);
}

const JOB_ROOT = "/tmp/.eve/jobs";
const MAX_LOG_COMMAND_LENGTH = 240;
const MAX_BASH_INTERNAL_OUTPUT_BYTES = MAX_OUTPUT_BYTES * 2 + 16 * 1024;
const MAX_BASH_CONTROL_OUTPUT_BYTES = 4 * 1024;
const STREAM_TAIL_THRESHOLD_BYTES = 512 * 1024;
const STREAM_HEAD_BYTES = MAX_OUTPUT_BYTES;
const STREAM_TAIL_BYTES = MAX_OUTPUT_BYTES * 2;
const INTERNAL_SPLIT_THRESHOLD_BYTES = MAX_OUTPUT_BYTES * 2;
const INTERNAL_HEAD_SLICE_BYTES = HEAD_OUTPUT_BYTES + 4 * 1024;
const INTERNAL_TAIL_SLICE_BYTES = TAIL_OUTPUT_BYTES + 4 * 1024;
const FALLBACK_KILL_GRACE_MS = 500;
const FALLBACK_FINISH_GRACE_MS = 2_000;
const STREAM_HOLD_BACK_CHARS = 384;

const MEASURE_STREAM = `_eve_keep=0
_eve_measure_stream() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ] || return 1
  _eve_bytes=$(wc -c 2>/dev/null < "$1") || { _eve_bytes=0; _eve_keep=1; }
  if [ "$_eve_bytes" -ge ${MAX_OUTPUT_BYTES} ]; then
    _eve_keep=1
  elif [ "$_eve_keep" -eq 0 ] && [ "$_eve_bytes" -gt ${Math.min(MAX_OUTPUT_LINES, MAX_LINE_LENGTH)} ]; then
    LC_ALL=C awk 'NR > ${MAX_OUTPUT_LINES} || length($0) > ${MAX_LINE_LENGTH} { exit 1 }' 2>/dev/null < "$1" || _eve_keep=1
  fi
}`;

function buildLauncherScript(maxSpillFileBytes: number): string {
  return `_eve_d=$1 _eve_cmd=$2 _eve_meta=$3 _eve_split=$4 _eve_init_body=$5
shift 5
mkdir -p "$_eve_d" 2>/dev/null || { unset _eve_d _eve_meta _eve_split _eve_init_body; { eval "$_eve_cmd"; } 2>&1; exit $?; }
trap 'exit 0' USR1
echo "\${BASHPID:-$$}" > "$_eve_d/launcher"
printf '%s' "$_eve_init_body" > "$_eve_d/init.sh" 2>/dev/null || true
set -m
(
  trap : TERM INT
  (
    _eve_run=$_eve_cmd
    _eve_init="$_eve_d/init.sh"
    unset _eve_d _eve_cmd _eve_meta _eve_split _eve_init_body
    if [ -f "$_eve_init" ] && [ ! -L "$_eve_init" ]; then
      BASH_ENV="$_eve_init" exec bash -c -- "$_eve_run"
    else
      unset _eve_init
      exec bash -c -- "$_eve_run"
    fi
  ) > "$_eve_d/stdout" 2>&1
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
_eve_ps=""
if [ -f "$_eve_d/pipestatus" ] && [ ! -L "$_eve_d/pipestatus" ]; then
  _eve_ps=$(head -c 128 "$_eve_d/pipestatus" 2>/dev/null | tr '\\n' ',' | tr -cd '0-9,')
fi
${MEASURE_STREAM}
_eve_out_bytes=0
_eve_oversized=0
if _eve_measure_stream "$_eve_d/stdout"; then
  _eve_out_bytes=$_eve_bytes
  if [ "$_eve_out_bytes" -gt ${maxSpillFileBytes} ]; then
    _eve_keep=0
    _eve_oversized=1
  fi
  if [ "$_eve_out_bytes" -gt ${STREAM_TAIL_THRESHOLD_BYTES} ]; then
    if [ "$code" -ne 0 ]; then
      head -c ${STREAM_HEAD_BYTES} "$_eve_d/stdout"
      printf '%s' "$_eve_split"
      tail -c ${STREAM_TAIL_BYTES} "$_eve_d/stdout"
    else
      tail -c ${STREAM_TAIL_BYTES} "$_eve_d/stdout"
    fi
  else
    cat "$_eve_d/stdout"
  fi
fi
if [ "$_eve_keep" -eq 0 ]; then
  rm -rf "$_eve_d"
else
  rm -f "$_eve_d/init.sh" "$_eve_d/pipestatus" "$_eve_d/pid" "$_eve_d/launcher" 2>/dev/null || true
  [ -f "$_eve_d/stdout" ] && [ ! -L "$_eve_d/stdout" ] && chmod 0444 "$_eve_d/stdout" 2>/dev/null || true
fi
printf '%s:%s:%s:%s:%s:%s' "$_eve_meta" "$_eve_keep" "$_eve_out_bytes" "$_eve_oversized" "$_eve_ps" "$_eve_meta"
exit "$code"`;
}

export interface BashInput {
  readonly command: string;
  readonly timeout?: number;
}

export interface BashSpillLimits {
  readonly maxEnvBytes: number;
  readonly maxFiles: number;
  readonly maxTotalBytes: number;
}

export interface BashExecutionOptions {
  readonly abortSignal?: AbortSignal;
  readonly onTimeout?: "background" | "kill";
  readonly spillLimits?: Partial<BashSpillLimits>;
  readonly yieldSeconds?: number;
  readonly yieldSignal?: AbortSignal;
}

export interface BashExecutionMetadata {
  readonly disposition: "background" | "kill";
  readonly effectiveWaitSeconds: number;
  readonly outPath?: string;
  readonly outVar?: string;
  readonly pipestatus: readonly number[] | null;
  readonly requestedTimeoutSeconds?: number;
  readonly timedOut: boolean;
  readonly timeoutClamped: boolean;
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

interface BoundedStream {
  readonly fileRetained: boolean;
  readonly headLines: number;
  readonly headText: string;
  readonly overflowed: boolean;
  readonly oversized: boolean;
  readonly pipestatus: readonly number[] | null;
  readonly splitStreamed: boolean;
  readonly tailText: string;
  readonly totalBytes?: number;
  readonly totalLogicalLines?: number;
}

interface SpillEntry {
  readonly bytes: number;
  readonly directory: string;
  readonly id: number;
  readonly path: string;
  readonly varName: string;
}

interface SpillRegistry {
  readonly entries: SpillEntry[];
  nextId: number;
  totalBytes: number;
}

const bashExecutionMetadata = new WeakMap<object, BashExecutionMetadata>();
const sessionSpillRegistries = new WeakMap<object, SpillRegistry>();

export function getBashExecutionMetadata(result: unknown): BashExecutionMetadata | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  return bashExecutionMetadata.get(result);
}

export function withBashExecutionMetadata<T extends object>(
  result: T,
  metadata: BashExecutionMetadata,
): T {
  bashExecutionMetadata.set(result, metadata);
  return result;
}

function getSpillRegistry(sandbox: object): SpillRegistry {
  const root = getSessionIdentity(sandbox);
  let registry = sessionSpillRegistries.get(root);
  if (registry === undefined) {
    registry = { entries: [], nextId: 1, totalBytes: 0 };
    sessionSpillRegistries.set(root, registry);
  }
  return registry;
}

function resolveSpillLimits(overrides?: Partial<BashSpillLimits>): BashSpillLimits {
  return {
    maxEnvBytes: overrides?.maxEnvBytes ?? MAX_SPILL_ENV_BYTES,
    maxFiles: overrides?.maxFiles ?? MAX_SPILL_FILES,
    maxTotalBytes: overrides?.maxTotalBytes ?? MAX_SPILL_TOTAL_BYTES,
  };
}

function spillEnvBytes(entries: readonly SpillEntry[]): number {
  let bytes = 0;
  for (const entry of entries) {
    bytes += Buffer.byteLength(entry.varName) + 1 + Buffer.byteLength(entry.path) + 1;
  }
  return bytes;
}

export function getBashSpillEnv(sandbox: object): Readonly<Record<string, string>> {
  const registry = sessionSpillRegistries.get(getSessionIdentity(sandbox));
  if (registry === undefined || registry.entries.length === 0) return {};
  const env: Record<string, string> = {};
  for (const entry of registry.entries) {
    env[entry.varName] = entry.path;
  }
  return env;
}

async function registerFinalizedSpill(
  sandbox: SandboxSession,
  input: {
    readonly bytes: number;
    readonly directory: string;
    readonly limits?: Partial<BashSpillLimits>;
    readonly path: string;
  },
): Promise<{ readonly outPath: string; readonly outVar: string } | undefined> {
  const limits = resolveSpillLimits(input.limits);
  if (!Number.isFinite(input.bytes) || input.bytes < 0 || input.bytes > limits.maxTotalBytes) {
    await cleanupEvictedSpills(sandbox, [input.directory]);
    return undefined;
  }
  const registry = getSpillRegistry(sandbox);
  const id = registry.nextId++;
  const varName = `OUT_${id}`;
  const entry: SpillEntry = {
    bytes: input.bytes,
    directory: input.directory,
    id,
    path: input.path,
    varName,
  };
  if (spillEnvBytes([entry]) > limits.maxEnvBytes) {
    await cleanupEvictedSpills(sandbox, [input.directory]);
    return undefined;
  }
  registry.entries.push(entry);
  registry.totalBytes += entry.bytes;
  const evictedDirs: string[] = [];
  while (
    registry.entries.length > 1 &&
    (registry.entries.length > limits.maxFiles ||
      registry.totalBytes > limits.maxTotalBytes ||
      spillEnvBytes(registry.entries) > limits.maxEnvBytes)
  ) {
    const oldest = registry.entries.shift()!;
    registry.totalBytes -= oldest.bytes;
    evictedDirs.push(oldest.directory);
  }
  await cleanupEvictedSpills(sandbox, evictedDirs);
  return { outPath: entry.path, outVar: entry.varName };
}

async function cleanupEvictedSpills(
  sandbox: SandboxSession,
  directories: readonly string[],
): Promise<void> {
  if (directories.length === 0) return;
  const quoted = directories.map((dir) => shellQuote(dir)).join(" ");
  try {
    await runInternalCommand(
      sandbox,
      Object.assign(
        {
          command: `rm -rf -- ${quoted}`,
          maxOutputBytes: MAX_BASH_CONTROL_OUTPUT_BYTES,
        },
        { [Symbol.for("eve.sandbox.cleanup")]: true },
      ),
    );
  } catch {}
}

export function resolveBashTimeoutClamping(
  timeout: number | undefined,
  yieldSeconds: number | undefined,
): {
  readonly effectiveWaitSeconds: number;
  readonly requestedTimeoutSeconds?: number;
  readonly timeoutClamped: boolean;
} {
  const effectiveWaitSeconds = resolveBashWaitSeconds(timeout, yieldSeconds);
  const timeoutClamped =
    timeout !== undefined && Number.isFinite(timeout) && timeout > BASH_MAX_YIELD_SECONDS;
  return {
    effectiveWaitSeconds,
    ...(timeoutClamped && { requestedTimeoutSeconds: timeout }),
    timeoutClamped,
  };
}

export function formatPipestatusNote(
  pipestatus: readonly number[] | null | undefined,
  exitCode: number,
  timedOut = false,
): string | undefined {
  if (exitCode !== 0 || timedOut || pipestatus == null || pipestatus.length < 2) {
    return undefined;
  }
  const hasRealUpstreamFailure = pipestatus.slice(0, -1).some((code) => code !== 0 && code !== 141);
  if (!hasRealUpstreamFailure) return undefined;
  return `[stages: ${pipestatus.join(" | ")}]`;
}

export function formatTimeoutClampingNote(input: {
  readonly completedEarly: boolean;
  readonly effectiveWaitSeconds: number;
  readonly requestedTimeoutSeconds: number;
}): string {
  const unitHint =
    input.requestedTimeoutSeconds >= 1_000 ? " (timeout is in seconds, not milliseconds)" : "";
  if (input.completedEarly) {
    return `[note: timeout=${input.requestedTimeoutSeconds} exceeds the ${BASH_MAX_YIELD_SECONDS}s kill limit${unitHint}; effective foreground wait is ${input.effectiveWaitSeconds}s (would continue in background if still running).]`;
  }
  return `[note: timeout=${input.requestedTimeoutSeconds} exceeds the ${BASH_MAX_YIELD_SECONDS}s kill limit${unitHint}; waited ${input.effectiveWaitSeconds}s in foreground and continued in background.]`;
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
  const clamping = resolveBashTimeoutClamping(args.timeout, options.yieldSeconds);
  const disposition: "background" | "kill" = options.onTimeout ?? "background";
  const result = await withDevelopmentSandboxProgress(command, () =>
    runCommand(
      sandbox,
      args.command,
      clamping,
      options.abortSignal,
      disposition,
      options.yieldSignal,
      options.spillLimits,
    ),
  );
  logDevelopmentSandboxCommand(
    result.status === "running"
      ? `eve: sandbox command still running as pid ${result.pid}: ${command}`
      : `eve: sandbox command finished (exit ${result.exitCode}): ${command}`,
  );
  return result;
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

export function formatBashPromotionPreview(
  result: BashRunningResult,
  waitSeconds: number,
  clamping?: {
    readonly effectiveWaitSeconds: number;
    readonly requestedTimeoutSeconds?: number;
    readonly timeoutClamped: boolean;
  },
): string {
  const streams = [result.stdout, result.stderr && `[stderr]\n${result.stderr}`]
    .filter((stream) => stream.length > 0)
    .map((stream) => (stream.endsWith("\n") ? stream : `${stream}\n`))
    .join("\n");
  const meta = clamping ?? getBashExecutionMetadata(result);
  const clampLine =
    meta?.timeoutClamped === true && meta.requestedTimeoutSeconds !== undefined
      ? `\n${formatTimeoutClampingNote({
          completedEarly: false,
          effectiveWaitSeconds: meta.effectiveWaitSeconds,
          requestedTimeoutSeconds: meta.requestedTimeoutSeconds,
        })}`
      : "";
  return (
    `${streams}` +
    `Still running after ${waitSeconds}s (pid ${result.pid}, output in ${result.outputDirectory}). ` +
    `Stop it with ${TASK_CANCEL_TOOL_NAME} if it appears hung.${clampLine}`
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

function buildBoundedFromRaw(
  text: string,
  totalBytes: number,
  splitMarker: string | undefined,
  options: {
    readonly fileRetained: boolean;
    readonly oversized: boolean;
    readonly pipestatus: readonly number[] | null;
  },
): BoundedStream {
  if (splitMarker !== undefined) {
    const idx = text.indexOf(splitMarker);
    if (idx !== -1) {
      return {
        fileRetained: options.fileRetained,
        headLines: 0,
        headText: text.slice(0, idx),
        overflowed: true,
        oversized: options.oversized,
        pipestatus: options.pipestatus,
        splitStreamed: true,
        tailText: text.slice(idx + splitMarker.length),
        totalBytes,
      };
    }
  }
  return {
    fileRetained: options.fileRetained,
    headLines: 0,
    headText: "",
    overflowed: totalBytes > Buffer.byteLength(text),
    oversized: options.oversized,
    pipestatus: options.pipestatus,
    splitStreamed: false,
    tailText: text,
    totalBytes,
  };
}

function buildStreamReadCommands(
  marker: string,
  quotedDir: string,
  codeExpr: string,
  splitMarker: string,
  maxSpillFileBytes: number,
): string[] {
  return [
    MEASURE_STREAM,
    `out_bytes=0; err_bytes=0; _eve_oversized=0; _eve_ps=""`,
    `if [ -f pipestatus ] && [ ! -L pipestatus ]; then _eve_ps=$(head -c 128 pipestatus 2>/dev/null | tr '\\n' ',' | tr -cd '0-9,'); fi`,
    `_eve_measure_stream stdout && out_bytes=$_eve_bytes`,
    `_eve_measure_stream stderr && err_bytes=$_eve_bytes`,
    `if [ "$out_bytes" -gt ${maxSpillFileBytes} ] || [ "$err_bytes" -gt ${maxSpillFileBytes} ]; then _eve_keep=0; _eve_oversized=1; fi`,
    `printf '%s done %s %d %d %s %s %s\\n' ${marker} ${codeExpr} "$out_bytes" "$err_bytes" "$_eve_keep" "$_eve_oversized" "$_eve_ps"`,
    `if [ -f stdout ] && [ ! -L stdout ]; then`,
    `  if [ ${codeExpr} -ne 0 ] && [ "$out_bytes" -gt ${INTERNAL_SPLIT_THRESHOLD_BYTES} ]; then`,
    `    head -c ${INTERNAL_HEAD_SLICE_BYTES} stdout 2>/dev/null`,
    `    printf '%s' ${shellQuote(splitMarker)}`,
    `    tail -c ${INTERNAL_TAIL_SLICE_BYTES} stdout 2>/dev/null`,
    `  elif [ "$out_bytes" -gt ${MAX_OUTPUT_BYTES} ]; then`,
    `    tail -c ${MAX_OUTPUT_BYTES} stdout 2>/dev/null`,
    `  else`,
    `    cat stdout 2>/dev/null`,
    `  fi`,
    `fi`,
    `[ -f stderr ] && [ ! -L stderr ] && tail -c ${MAX_OUTPUT_BYTES} stderr >&2 2>/dev/null`,
    `if [ "$_eve_keep" -eq 0 ]; then`,
    `  rm -rf ${quotedDir}`,
    `else`,
    `  rm -f init.sh pipestatus pid launcher 2>/dev/null || true`,
    `  [ -f stdout ] && [ ! -L stdout ] && chmod 0444 stdout 2>/dev/null || true`,
    `  [ -f stderr ] && [ ! -L stderr ] && chmod 0444 stderr 2>/dev/null || true`,
    `fi`,
  ];
}

function parsePipestatus(raw: string | undefined): readonly number[] | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim().replace(/^,+|,+$/gu, "");
  if (trimmed.length === 0) return null;
  const parts = trimmed.split(",").filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const codes: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return null;
    const code = Number(part);
    if (!Number.isInteger(code) || code < 0 || code > 255) return null;
    codes.push(code);
  }
  return codes;
}

async function parseReadStreamsOutput(
  sandbox: SandboxSession,
  raw: { readonly stdout: string; readonly stderr: string },
  marker: string,
  directory: string,
  splitMarker: string,
  options: { readonly limits?: Partial<BashSpillLimits>; readonly timedOut: boolean },
): Promise<
  | {
      readonly exitCode: number;
      readonly outPath?: string;
      readonly outVar?: string;
      readonly pipestatus: readonly number[] | null;
      readonly streams: BashStreams;
    }
  | undefined
> {
  const match = new RegExp(
    `(?:^|\\n)${marker} done (\\d+) (\\d+) (\\d+) (\\d+)(?: (\\d+) ([^\\n]*))?\\n`,
  ).exec(raw.stdout);
  if (match === null) return undefined;
  const rawCode = Number(match[1]);
  const exitCode = Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 255 ? rawCode : 1;
  const outBytes = Number(match[2]);
  const errBytes = Number(match[3]);
  const fileRetained = match[4] === "1";
  const oversized = match[5] === "1";
  const pipestatus = parsePipestatus(match[6]);
  const stdoutText = raw.stdout.slice(match.index + match[0].length);
  const failureMode = exitCode !== 0 || options.timedOut;

  const formatted = await formatFinalizedStreams(
    sandbox,
    {
      stderr: buildBoundedFromRaw(raw.stderr, errBytes, undefined, {
        fileRetained: fileRetained && errBytes > 0,
        oversized,
        pipestatus: null,
      }),
      stdout: buildBoundedFromRaw(stdoutText, outBytes, splitMarker, {
        fileRetained: fileRetained && outBytes > 0,
        oversized,
        pipestatus,
      }),
    },
    {
      directory: fileRetained ? directory : undefined,
      failureMode,
      limits: options.limits,
    },
  );
  return {
    exitCode,
    ...(formatted.outPath !== undefined && { outPath: formatted.outPath }),
    ...(formatted.outVar !== undefined && { outVar: formatted.outVar }),
    pipestatus,
    streams: formatted.streams,
  };
}

export async function pollBashJobOnSandbox(
  sandbox: SandboxSession,
  handoff: BashJobHandoff,
  options: { readonly spillLimits?: Partial<BashSpillLimits> } = {},
): Promise<
  | { readonly status: "running" }
  | { readonly result: BashCompletedResult; readonly status: "completed" }
> {
  const pid = assertValidPid(handoff.pid);
  const id = randomUUID();
  const marker = `eve-bash-poll:${id.slice(0, 8)}`;
  const splitMarker = `eve-bash-split:${id}`;
  const quoted = shellQuote(handoff.directory);
  const limits = resolveSpillLimits(options.spillLimits);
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
      ...buildStreamReadCommands(marker, quoted, '"$code"', splitMarker, limits.maxTotalBytes),
    ].join("\n"),
    maxOutputBytes: MAX_BASH_INTERNAL_OUTPUT_BYTES,
  });
  if (new RegExp(`(?:^|\\n)${marker} running(?:\\n|$)`).test(raw.stdout)) {
    return { status: "running" };
  }
  const parsed = await parseReadStreamsOutput(
    sandbox,
    raw,
    marker,
    handoff.directory,
    splitMarker,
    {
      limits: options.spillLimits,
      timedOut: false,
    },
  );
  if (parsed === undefined) {
    return {
      result: withBashExecutionMetadata(
        {
          exitCode: 1,
          status: "completed",
          stderr: "",
          stdout: `Process group ${handoff.pid} exited without an exit code.\n`,
          truncated: false,
        },
        {
          disposition: "background",
          effectiveWaitSeconds: BASH_YIELD_SECONDS,
          pipestatus: null,
          timedOut: false,
          timeoutClamped: false,
        },
      ),
      status: "completed",
    };
  }
  return {
    result: withBashExecutionMetadata(
      { ...parsed.streams, exitCode: parsed.exitCode, status: "completed" },
      {
        disposition: "background",
        effectiveWaitSeconds: BASH_YIELD_SECONDS,
        ...(parsed.outPath !== undefined && { outPath: parsed.outPath }),
        ...(parsed.outVar !== undefined && { outVar: parsed.outVar }),
        pipestatus: parsed.pipestatus,
        timedOut: false,
        timeoutClamped: false,
      },
    ),
    status: "completed",
  };
}

export async function cancelBashJobOnSandbox(
  sandbox: SandboxSession,
  handoff: BashJobHandoff,
  options: { readonly keepOutputDirectory?: boolean; readonly makeReadOnly?: boolean } = {},
): Promise<void> {
  const pid = assertValidPid(handoff.pid);
  const quoted = shellQuote(handoff.directory);
  const suffix =
    options.keepOutputDirectory === true
      ? options.makeReadOnly === true
        ? `; rm -f ${quoted}/init.sh ${quoted}/pipestatus ${quoted}/pid ${quoted}/launcher 2>/dev/null || true; [ -f ${quoted}/stdout ] && [ ! -L ${quoted}/stdout ] && chmod 0444 ${quoted}/stdout 2>/dev/null || true`
        : ""
      : `; rm -rf ${quoted}`;
  try {
    await runInternalCommand(
      sandbox,
      Object.assign(
        {
          command: `${killProcessGroupShell(pid)}${suffix}`,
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
  options: { readonly spillLimits?: Partial<BashSpillLimits> } = {},
): Promise<BashCompletedResult> {
  const pid = assertValidPid(handoff.pid);
  const id = randomUUID();
  const marker = `eve-bash-timeout:${id.slice(0, 8)}`;
  const splitMarker = `eve-bash-split:${id}`;
  const quoted = shellQuote(handoff.directory);
  const limits = resolveSpillLimits(options.spillLimits);
  try {
    const raw = await runInternalCommand(sandbox, {
      command: [
        killProcessGroupShell(pid),
        `cd ${quoted} 2>/dev/null || exit 0`,
        ...buildStreamReadCommands(marker, quoted, "124", splitMarker, limits.maxTotalBytes),
      ].join("\n"),
      maxOutputBytes: MAX_BASH_INTERNAL_OUTPUT_BYTES,
    });
    const parsed = await parseReadStreamsOutput(
      sandbox,
      raw,
      marker,
      handoff.directory,
      splitMarker,
      { limits: options.spillLimits, timedOut: true },
    );
    if (parsed !== undefined) {
      return withBashExecutionMetadata(
        {
          exitCode: 124,
          status: "completed",
          stderr: parsed.streams.stderr,
          stdout: appendLine(parsed.streams.stdout, message),
          truncated: parsed.streams.truncated,
        },
        {
          disposition: "background",
          effectiveWaitSeconds: BASH_YIELD_SECONDS,
          ...(parsed.outPath !== undefined && { outPath: parsed.outPath }),
          ...(parsed.outVar !== undefined && { outVar: parsed.outVar }),
          pipestatus: null,
          timedOut: true,
          timeoutClamped: false,
        },
      );
    }
  } catch {}
  return withBashExecutionMetadata(
    {
      exitCode: 124,
      status: "completed",
      stderr: "",
      stdout: `${message}\n`,
      truncated: false,
    },
    {
      disposition: "background",
      effectiveWaitSeconds: BASH_YIELD_SECONDS,
      pipestatus: null,
      timedOut: true,
      timeoutClamped: false,
    },
  );
}

async function runCommand(
  sandbox: SandboxSession,
  command: string,
  clamping: {
    readonly effectiveWaitSeconds: number;
    readonly requestedTimeoutSeconds?: number;
    readonly timeoutClamped: boolean;
  },
  signal: AbortSignal | undefined,
  onTimeout: "background" | "kill" = "background",
  yieldSignal?: AbortSignal,
  spillLimits?: Partial<BashSpillLimits>,
): Promise<BashResult> {
  signal?.throwIfAborted();
  const waitSeconds = clamping.effectiveWaitSeconds;
  const id = randomUUID();
  const jobId = id.slice(0, 8);
  const metaMarker = `eve-bash-meta:${id}`;
  const splitMarker = `eve-bash-split:${id}`;
  const directory = `${getSessionJobsRoot(sandbox) ?? JOB_ROOT}/${jobId}`;
  const limits = resolveSpillLimits(spillLimits);
  const controller = new AbortController();
  const cancel = () => {
    controller.abort(signal?.reason);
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
    const spillEnv = getBashSpillEnv(sandbox);
    const child = await spawnBoundedCommand(sandbox, {
      ...(Object.keys(spillEnv).length > 0 && { env: spillEnv }),
      signal: controller.signal,
      command: launchCommand(command, directory, metaMarker, splitMarker, limits.maxTotalBytes),
    });
    const finished = Promise.all([
      readBoundedStream(child.stdout, metaMarker, splitMarker),
      readBoundedStream(child.stderr, metaMarker, splitMarker),
      child.wait(),
    ]).then(([stdout, stderr, { exitCode }]) => ({ exitCode, stderr, stdout }));
    const startedAt = Date.now();
    const waited = await waitUpToOrYield(finished, waitSeconds * 1000, yieldSignal);
    if (waited.kind === "done") {
      return await completed(sandbox, directory, waited.value, {
        clamping,
        disposition: onTimeout,
        limits: spillLimits,
      });
    }
    let yielded = waited.kind === "yielded";
    let claimed = await claimRunningJob(sandbox, directory, jobId, waitSeconds, {
      includeHead: !yielded && onTimeout === "kill",
    });
    if (claimed === undefined && yielded) {
      const remainingMs = Math.max(0, waitSeconds * 1000 - (Date.now() - startedAt));
      const finishedAfterYield = await waitUpTo(finished, remainingMs);
      if (finishedAfterYield !== undefined) {
        return await completed(sandbox, directory, finishedAfterYield, {
          clamping,
          disposition: onTimeout,
          limits: spillLimits,
        });
      }
      yielded = false;
      claimed = await claimRunningJob(sandbox, directory, jobId, waitSeconds, {
        includeHead: onTimeout === "kill",
      });
    }
    if (claimed === undefined) {
      const raced = await waitUpTo(finished, FALLBACK_FINISH_GRACE_MS);
      if (raced !== undefined) {
        return await completed(sandbox, directory, raced, {
          clamping,
          disposition: onTimeout,
          limits: spillLimits,
        });
      }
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
        const formatted = await formatFinalizedStreams(
          sandbox,
          { stderr: aborted.stderr, stdout: aborted.stdout },
          { directory: undefined, failureMode: true, limits: spillLimits },
        );
        return withBashExecutionMetadata(
          {
            exitCode: aborted.exitCode !== 0 ? aborted.exitCode : 124,
            status: "completed",
            stderr: formatted.streams.stderr,
            stdout: appendLine(formatted.streams.stdout, timeoutMsg),
            truncated: formatted.streams.truncated,
          },
          {
            disposition: onTimeout,
            effectiveWaitSeconds: clamping.effectiveWaitSeconds,
            pipestatus: null,
            ...(clamping.requestedTimeoutSeconds !== undefined && {
              requestedTimeoutSeconds: clamping.requestedTimeoutSeconds,
            }),
            timedOut: true,
            timeoutClamped: clamping.timeoutClamped,
          },
        );
      }
      return withBashExecutionMetadata(
        {
          exitCode: 124,
          status: "completed",
          stderr: "",
          stdout: `${timeoutMsg}\n`,
          truncated: false,
        },
        {
          disposition: onTimeout,
          effectiveWaitSeconds: clamping.effectiveWaitSeconds,
          pipestatus: null,
          ...(clamping.requestedTimeoutSeconds !== undefined && {
            requestedTimeoutSeconds: clamping.requestedTimeoutSeconds,
          }),
          timedOut: true,
          timeoutClamped: clamping.timeoutClamped,
        },
      );
    }
    void finished.catch(() => {});
    if (!yielded && onTimeout === "kill") {
      const oversized =
        claimed.stdoutStream.totalBytes !== undefined &&
        claimed.stdoutStream.totalBytes > limits.maxTotalBytes;
      const previewCheck = formatStreamPreview(claimed.stdoutStream, undefined, true);
      const shouldRetain = previewCheck.truncated && !oversized;
      await cancelBashJobOnSandbox(
        sandbox,
        { directory: claimed.directory, pid: claimed.pid },
        { keepOutputDirectory: shouldRetain, makeReadOnly: shouldRetain },
      );
      const formatted = await formatFinalizedStreams(
        sandbox,
        {
          stderr: claimed.stderrStream,
          stdout: { ...claimed.stdoutStream, fileRetained: shouldRetain, oversized },
        },
        {
          directory: shouldRetain ? claimed.directory : undefined,
          failureMode: true,
          limits: spillLimits,
        },
      );
      return withBashExecutionMetadata(
        {
          exitCode: 124,
          status: "completed",
          stderr: formatted.streams.stderr,
          stdout: appendLine(
            formatted.streams.stdout,
            `Command timed out after ${waitSeconds} seconds and was killed.`,
          ),
          truncated: formatted.streams.truncated,
        },
        {
          disposition: "kill",
          effectiveWaitSeconds: clamping.effectiveWaitSeconds,
          ...(formatted.outPath !== undefined && { outPath: formatted.outPath }),
          ...(formatted.outVar !== undefined && { outVar: formatted.outVar }),
          pipestatus: null,
          ...(clamping.requestedTimeoutSeconds !== undefined && {
            requestedTimeoutSeconds: clamping.requestedTimeoutSeconds,
          }),
          timedOut: true,
          timeoutClamped: clamping.timeoutClamped,
        },
      );
    }
    const runningResult: BashRunningResult = {
      ...formatRunningStreams(
        { stderr: claimed.stderrStream, stdout: claimed.stdoutStream },
        claimed.directory,
      ),
      message: claimed.message,
      outputDirectory: claimed.directory,
      pid: claimed.pid,
      status: "running",
      ...(yielded && { yieldedBySignal: true as const }),
    };
    return withBashExecutionMetadata(runningResult, {
      disposition: "background",
      effectiveWaitSeconds: clamping.effectiveWaitSeconds,
      pipestatus: null,
      ...(clamping.requestedTimeoutSeconds !== undefined && {
        requestedTimeoutSeconds: clamping.requestedTimeoutSeconds,
      }),
      timedOut: false,
      timeoutClamped: clamping.timeoutClamped,
    });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function launchCommand(
  command: string,
  directory: string,
  metaMarker: string,
  splitMarker: string,
  maxSpillFileBytes: number,
): string {
  const psFile = `${directory}/pipestatus`;
  const trapBody = `printf "%s\\n" "\${PIPESTATUS[@]}" > ${shellQuote(psFile)} 2>/dev/null`;
  const initBody = `unset BASH_ENV\ntrap ${shellQuote(trapBody)} EXIT\n`;
  return [
    `if command -v bash >/dev/null 2>&1 && kill -0 "$$" 2>/dev/null; then`,
    `  set -- ${shellQuote(directory)} ${shellQuote(command)} ${shellQuote(metaMarker)} ${shellQuote(splitMarker)} ${shellQuote(initBody)}`,
    `  eval ${shellQuote(buildLauncherScript(maxSpillFileBytes))}`,
    `fi`,
    `{ eval ${shellQuote(command)}; } 2>&1`,
  ].join("\n");
}

interface ClaimedRunningJob {
  readonly directory: string;
  readonly message: string;
  readonly pid: number;
  readonly stderrStream: BoundedStream;
  readonly stdoutStream: BoundedStream;
}

async function claimRunningJob(
  sandbox: SandboxSession,
  directory: string,
  jobId: string,
  waitSeconds: number,
  options: { readonly includeHead?: boolean } = {},
): Promise<ClaimedRunningJob | undefined> {
  const marker = `eve-bash:${jobId}`;
  const splitMarker = `eve-bash-split:${jobId}-${randomUUID().slice(0, 8)}`;
  const includeHead = options.includeHead === true;
  const raw = await runInternalCommand(sandbox, {
    command: [
      `cd ${shellQuote(directory)} 2>/dev/null || exit 0`,
      `i=0; while [ "$i" -lt 20 ] && { [ ! -s pid ] || [ ! -f stdout ]; }; do sleep 0.025; i=$((i+1)); done`,
      `[ -f pid ] && [ ! -L pid ] && [ -s pid ] && [ -f stdout ] && [ ! -L stdout ] && mkdir claimed 2>/dev/null || exit 0`,
      `launcher_pid="$(head -c 16 launcher 2>/dev/null)"`,
      `case "$launcher_pid" in ''|*[!0-9]*) ;; *) kill -USR1 "$launcher_pid" 2>/dev/null ;; esac`,
      `job_pid="$(head -c 16 pid 2>/dev/null)"`,
      `case "$job_pid" in ''|*[!0-9]*) exit 0 ;; esac`,
      `out_bytes="$(($(wc -c < stdout)))"`,
      `err_bytes=0; [ -f stderr ] && [ ! -L stderr ] && err_bytes="$(($(wc -c < stderr)))"`,
      `printf '%s %s %s %s\\n' ${marker} "$job_pid" "$out_bytes" "$err_bytes"`,
      ...(includeHead
        ? [
            `if [ "$out_bytes" -gt ${INTERNAL_SPLIT_THRESHOLD_BYTES} ]; then`,
            `  head -c ${INTERNAL_HEAD_SLICE_BYTES} stdout`,
            `  printf '%s' ${shellQuote(splitMarker)}`,
            `  tail -c ${INTERNAL_TAIL_SLICE_BYTES} stdout`,
            `else`,
            `  cat stdout`,
            `fi`,
          ]
        : [`tail -c ${MAX_OUTPUT_BYTES} stdout`]),
      `[ -f stderr ] && [ ! -L stderr ] && tail -c ${MAX_OUTPUT_BYTES} stderr >&2`,
    ].join("\n"),
    maxOutputBytes: MAX_BASH_INTERNAL_OUTPUT_BYTES,
  });
  const match = new RegExp(`(?:^|\\n)${marker} (\\d+) (\\d+) (\\d+)\\n`).exec(raw.stdout);
  if (match === null) return undefined;
  const pid = Number(match[1]);
  const outBytes = Number(match[2]);
  const errBytes = Number(match[3]);
  const stdoutText = raw.stdout.slice(match.index + match[0].length);
  return {
    directory,
    message:
      `The command is still running after ${waitSeconds} seconds as process group ${pid}; this result includes its output so far. ` +
      `It keeps writing to ${directory}/stdout, and writes its exit code to ${directory}/exit when it finishes. ` +
      `Check on it with later commands such as \`tail ${directory}/stdout\` or \`cat ${directory}/exit\`, and stop it with \`kill -- -${pid}\`. ` +
      `If the command appears hung or unintended, stop it right away with \`kill -- -${pid}\` so it does not consume resources or hold locks. ` +
      `To wait for it in one call instead of polling, run \`while [ ! -e ${directory}/exit ] && kill -0 -- -${pid} 2>/dev/null; do sleep 1; done; cat ${directory}/exit 2>/dev/null || echo "process group ${pid} exited without an exit code"\` with a \`timeout\` of up to ${BASH_MAX_YIELD_SECONDS} seconds.`,
    pid,
    stderrStream: buildBoundedFromRaw(raw.stderr, errBytes, undefined, {
      fileRetained: false,
      oversized: false,
      pipestatus: null,
    }),
    stdoutStream: buildBoundedFromRaw(stdoutText, outBytes, includeHead ? splitMarker : undefined, {
      fileRetained: false,
      oversized: false,
      pipestatus: null,
    }),
  };
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  metaMarker: string,
  splitMarker: string,
): Promise<BoundedStream> {
  const decoder = new TextDecoder();
  const headLines: string[] = [];
  let headBytes = 0;
  let headFull = false;
  let headCurrent = "";
  let headHasTrailingNewline = false;

  let tailLines: { readonly text: string; readonly bytes: number }[] = [];
  let tailFirst = 0;
  let tailKeptBytes = 0;
  let tailCurrent = "";
  let overflowed = false;
  let seenSplit = false;
  let totalLogicalLines = 0;

  const appendToHead = (text: string) => {
    if (headFull) return;
    if (headCurrent.length <= MAX_LINE_LENGTH) {
      headCurrent += text.slice(0, MAX_LINE_LENGTH + 1 - headCurrent.length);
    }
  };
  const finishHeadLine = () => {
    if (headFull) return;
    const capped = capLineLength(headCurrent);
    const bytes = Buffer.byteLength(capped, "utf8") + 1;
    if (
      headLines.length >= HEAD_OUTPUT_LINES ||
      (headBytes + bytes > HEAD_OUTPUT_BYTES && headLines.length > 0)
    ) {
      headFull = true;
      headCurrent = "";
      return;
    }
    headLines.push(headCurrent);
    headBytes += bytes;
    headCurrent = "";
    headHasTrailingNewline = true;
  };

  const appendToTail = (text: string) => {
    if (tailCurrent.length <= MAX_LINE_LENGTH) {
      tailCurrent += text.slice(0, MAX_LINE_LENGTH + 1 - tailCurrent.length);
    }
  };
  const finishTailLine = () => {
    const bytes = Buffer.byteLength(capLineLength(tailCurrent)) + 1;
    tailLines.push({ bytes, text: tailCurrent });
    tailKeptBytes += bytes;
    tailCurrent = "";
    while (
      tailKeptBytes - tailLines[tailFirst]!.bytes > MAX_OUTPUT_BYTES ||
      tailLines.length - tailFirst > MAX_OUTPUT_LINES
    ) {
      tailKeptBytes -= tailLines[tailFirst]!.bytes;
      tailFirst++;
      overflowed = true;
    }
    if (tailFirst > tailLines.length - tailFirst) {
      tailLines.splice(0, tailFirst);
      tailFirst = 0;
    }
  };

  const feedText = (text: string) => {
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      const segment = text.slice(start, end);
      totalLogicalLines++;
      if (!seenSplit) {
        appendToHead(segment);
        finishHeadLine();
      }
      appendToTail(segment);
      finishTailLine();
      start = end + 1;
    }
    const remainder = text.slice(start);
    if (!seenSplit) {
      appendToHead(remainder);
    }
    appendToTail(remainder);
  };

  const finalizeSplit = () => {
    if (headCurrent.length > 0 && !headFull) {
      if (headLines.length === 0) {
        headLines.push(headCurrent);
        headHasTrailingNewline = false;
      }
    }
    headCurrent = "";
    headFull = true;
    seenSplit = true;
    overflowed = true;
    tailLines = [];
    tailFirst = 0;
    tailKeptBytes = 0;
    tailCurrent = "";
  };

  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    if (!seenSplit) {
      const splitIdx = pending.indexOf(splitMarker);
      if (splitIdx !== -1) {
        feedText(pending.slice(0, splitIdx));
        finalizeSplit();
        pending = pending.slice(splitIdx + splitMarker.length);
      }
    }
    if (pending.length > STREAM_HOLD_BACK_CHARS) {
      const cut = pending.length - STREAM_HOLD_BACK_CHARS;
      feedText(pending.slice(0, cut));
      pending = pending.slice(cut);
    }
  }
  pending += decoder.decode();
  if (!seenSplit) {
    const splitIdx = pending.indexOf(splitMarker);
    if (splitIdx !== -1) {
      feedText(pending.slice(0, splitIdx));
      finalizeSplit();
      pending = pending.slice(splitIdx + splitMarker.length);
    }
  }

  let fileRetained = false;
  let totalBytes: number | undefined;
  let oversized = false;
  let pipestatus: readonly number[] | null = null;

  if (pending.endsWith(metaMarker)) {
    const prefix = `${metaMarker}:`;
    const searchBefore = pending.length - metaMarker.length - 1;
    const startIdx = searchBefore >= 0 ? pending.lastIndexOf(prefix, searchBefore) : -1;
    if (startIdx !== -1 && pending[pending.length - metaMarker.length - 1] === ":") {
      const payload = pending.slice(
        startIdx + prefix.length,
        pending.length - metaMarker.length - 1,
      );
      const parts = payload.split(":");
      if (parts.length >= 4) {
        fileRetained = parts[0] === "1";
        const parsedBytes = Number(parts[1]);
        if (Number.isFinite(parsedBytes) && parsedBytes >= 0) totalBytes = parsedBytes;
        oversized = parts[2] === "1";
        pipestatus = parsePipestatus(parts[3]);
        pending = pending.slice(0, startIdx);
      }
    }
  }

  feedText(pending);

  if (tailCurrent.length > 0) {
    totalLogicalLines++;
  }
  if (!seenSplit && headCurrent.length > 0 && !headFull) {
    const capped = capLineLength(headCurrent);
    const bytes = Buffer.byteLength(capped, "utf8") + 1;
    if (
      headLines.length < HEAD_OUTPUT_LINES &&
      (headBytes + bytes <= HEAD_OUTPUT_BYTES || headLines.length === 0)
    ) {
      headLines.push(headCurrent);
      headHasTrailingNewline = false;
    }
  }

  const tailText = [...tailLines.slice(tailFirst).map((line) => line.text), tailCurrent].join("\n");
  const headText =
    headLines.length === 0 ? "" : headLines.join("\n") + (headHasTrailingNewline ? "\n" : "");
  const effectiveOverflowed =
    overflowed || (totalBytes !== undefined && totalBytes > STREAM_TAIL_THRESHOLD_BYTES);

  return {
    fileRetained,
    headLines: headLines.length,
    headText,
    overflowed: effectiveOverflowed,
    oversized,
    pipestatus,
    splitStreamed: seenSplit,
    tailText,
    ...(totalBytes !== undefined && { totalBytes }),
    ...(!seenSplit && { totalLogicalLines }),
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

async function completed(
  sandbox: SandboxSession,
  directory: string,
  done: {
    readonly exitCode: number;
    readonly stderr: BoundedStream;
    readonly stdout: BoundedStream;
  },
  context: {
    readonly clamping: {
      readonly effectiveWaitSeconds: number;
      readonly requestedTimeoutSeconds?: number;
      readonly timeoutClamped: boolean;
    };
    readonly disposition: "background" | "kill";
    readonly limits?: Partial<BashSpillLimits>;
  },
): Promise<BashCompletedResult> {
  const failureMode = done.exitCode !== 0;
  const formatted = await formatFinalizedStreams(
    sandbox,
    { stderr: done.stderr, stdout: done.stdout },
    {
      directory: done.stdout.fileRetained || done.stderr.fileRetained ? directory : undefined,
      failureMode,
      limits: context.limits,
    },
  );
  return withBashExecutionMetadata(
    {
      ...formatted.streams,
      exitCode: done.exitCode,
      status: "completed",
    },
    {
      disposition: context.disposition,
      effectiveWaitSeconds: context.clamping.effectiveWaitSeconds,
      ...(formatted.outPath !== undefined && { outPath: formatted.outPath }),
      ...(formatted.outVar !== undefined && { outVar: formatted.outVar }),
      pipestatus: done.stdout.pipestatus,
      ...(context.clamping.requestedTimeoutSeconds !== undefined && {
        requestedTimeoutSeconds: context.clamping.requestedTimeoutSeconds,
      }),
      timedOut: false,
      timeoutClamped: context.clamping.timeoutClamped,
    },
  );
}

function formatRunningStreams(
  streams: { readonly stderr: BoundedStream; readonly stdout: BoundedStream },
  outputDirectory: string,
): BashStreams {
  const stdout = formatStreamPreview(streams.stdout, `${outputDirectory}/stdout`, false);
  const stderr = formatStreamPreview(streams.stderr, `${outputDirectory}/stderr`, false);
  return {
    stderr: stderr.output,
    stdout: stdout.output,
    truncated: stdout.truncated || stderr.truncated,
  };
}

async function formatFinalizedStreams(
  sandbox: SandboxSession,
  streams: { readonly stderr: BoundedStream; readonly stdout: BoundedStream },
  options: {
    readonly directory: string | undefined;
    readonly failureMode: boolean;
    readonly limits?: Partial<BashSpillLimits>;
  },
): Promise<{
  readonly outPath?: string;
  readonly outVar?: string;
  readonly streams: BashStreams;
}> {
  let outVar: string | undefined;
  let outPath: string | undefined;

  const stdoutPreview = formatStreamBody(streams.stdout, options.failureMode);
  let stdoutSpill: { readonly outPath: string; readonly outVar: string } | undefined;
  if (
    stdoutPreview.truncated &&
    streams.stdout.fileRetained &&
    !streams.stdout.oversized &&
    options.directory !== undefined
  ) {
    stdoutSpill = await registerFinalizedSpill(sandbox, {
      bytes: streams.stdout.totalBytes ?? Buffer.byteLength(streams.stdout.tailText),
      directory: options.directory,
      limits: options.limits,
      path: `${options.directory}/stdout`,
    });
    if (stdoutSpill !== undefined) {
      outVar = stdoutSpill.outVar;
      outPath = stdoutSpill.outPath;
    }
  }
  const stdoutOutput = prependTruncationNote(
    "output",
    stdoutPreview,
    stdoutSpill !== undefined
      ? `; saved as $${stdoutSpill.outVar} (${stdoutSpill.outPath})`
      : streams.stdout.oversized || (stdoutPreview.truncated && stdoutPreview.kind !== "line-only")
        ? "; full output unavailable"
        : "",
  );

  const stderrPreview = formatStreamBody(streams.stderr, options.failureMode);
  let stderrSpill: { readonly outPath: string; readonly outVar: string } | undefined;
  if (
    stderrPreview.truncated &&
    streams.stderr.fileRetained &&
    !streams.stderr.oversized &&
    options.directory !== undefined
  ) {
    stderrSpill = await registerFinalizedSpill(sandbox, {
      bytes: streams.stderr.totalBytes ?? Buffer.byteLength(streams.stderr.tailText),
      directory: options.directory,
      limits: options.limits,
      path: `${options.directory}/stderr`,
    });
    if (stderrSpill !== undefined && outVar === undefined) {
      outVar = stderrSpill.outVar;
      outPath = stderrSpill.outPath;
    }
  }
  const stderrOutput = prependTruncationNote(
    "stderr",
    stderrPreview,
    stderrSpill !== undefined
      ? `; saved as $${stderrSpill.outVar} (${stderrSpill.outPath})`
      : streams.stderr.oversized || (stderrPreview.truncated && stderrPreview.kind !== "line-only")
        ? "; full output unavailable"
        : "",
  );

  return {
    ...(outPath !== undefined && { outPath }),
    ...(outVar !== undefined && { outVar }),
    streams: {
      stderr: stderrOutput,
      stdout: stdoutOutput,
      truncated: stdoutPreview.truncated || stderrPreview.truncated,
    },
  };
}

interface FormattedStreamBody {
  readonly headLines: number;
  readonly kind: "none" | "line-only" | "tail" | "head-tail";
  readonly output: string;
  readonly outputLines: number;
  readonly tailLines: number;
  readonly truncated: boolean;
}

function formatStreamBody(stream: BoundedStream, failureMode: boolean): FormattedStreamBody {
  if (failureMode) {
    if (stream.splitStreamed) {
      const sliced = formatHeadTailSlices({
        headText: stream.headText,
        tailText: stream.tailText,
        trimPartialBoundaries: true,
      });
      return {
        headLines: sliced.headLines,
        kind: "head-tail",
        output: sliced.output,
        outputLines: sliced.outputLines,
        tailLines: sliced.tailLines,
        truncated: true,
      };
    }
    if (stream.overflowed && stream.headText.length > 0) {
      const tailSlice = truncateTail(stream.tailText, {
        maxBytes: TAIL_OUTPUT_BYTES,
        maxLines: TAIL_OUTPUT_LINES,
      });
      const omittedLines =
        stream.totalLogicalLines !== undefined
          ? stream.totalLogicalLines - stream.headLines - tailSlice.outputLines
          : undefined;
      if (omittedLines === undefined || omittedLines > 0) {
        const sliced = formatHeadTailSlices({
          headText: stream.headText,
          ...(omittedLines !== undefined && { omittedLines }),
          tailText: stream.tailText,
        });
        return {
          headLines: sliced.headLines,
          kind: "head-tail",
          output: sliced.output,
          outputLines: sliced.outputLines,
          tailLines: sliced.tailLines,
          truncated: true,
        };
      }
    }
    const result = truncateHeadTail(stream.tailText);
    if (!stream.overflowed && !result.truncated) {
      return {
        headLines: result.headLines,
        kind: result.lineTruncated ? "line-only" : "none",
        output: result.output,
        outputLines: result.outputLines,
        tailLines: 0,
        truncated: result.lineTruncated,
      };
    }
    if (result.truncated) {
      return {
        headLines: result.headLines,
        kind: "head-tail",
        output: result.output,
        outputLines: result.outputLines,
        tailLines: result.tailLines,
        truncated: true,
      };
    }
    return {
      headLines: 0,
      kind: "tail",
      output: result.output,
      outputLines: result.outputLines,
      tailLines: result.outputLines,
      truncated: true,
    };
  }

  const result = truncateTail(stream.tailText);
  if (!stream.overflowed && !result.truncated) {
    return {
      headLines: 0,
      kind: result.lineTruncated ? "line-only" : "none",
      output: result.output,
      outputLines: result.outputLines,
      tailLines: result.outputLines,
      truncated: result.lineTruncated,
    };
  }
  return {
    headLines: 0,
    kind: "tail",
    output: result.output,
    outputLines: result.outputLines,
    tailLines: result.outputLines,
    truncated: true,
  };
}

function prependTruncationNote(
  label: "output" | "stderr",
  body: FormattedStreamBody,
  suffix: string,
): string {
  if (body.kind === "none") return body.output;
  if (body.kind === "line-only") {
    return suffix === ""
      ? body.output
      : `[${label} truncated: line exceeded ${MAX_LINE_LENGTH} chars${suffix}]\n${body.output}`;
  }
  if (body.kind === "head-tail") {
    return `[${label} truncated: showing first ${body.headLines} and last ${body.tailLines} lines${suffix}]\n${body.output}`;
  }
  return `[${label} truncated: showing last ${body.outputLines} lines${suffix}]\n${body.output}`;
}

function formatStreamPreview(
  stream: BoundedStream,
  livePath: string | undefined,
  failureMode: boolean,
): { readonly output: string; readonly truncated: boolean } {
  const body = formatStreamBody(stream, failureMode);
  const suffix = livePath === undefined ? "" : `; full output: ${livePath}`;
  return {
    output: prependTruncationNote("output", body, suffix),
    truncated: body.truncated,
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
