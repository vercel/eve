/**
 * Distills a crashed benchmark worker's stderr into a one-line cause.
 *
 * Node prints an uncaught error as a source excerpt (`file:///…:56`, the offending line, a caret),
 * the `Error: …` message, `at` frames, and a `Node.js vX` trailer. Live views and reports show only
 * the first line, so the excerpt hides the real cause. This keeps the thrown message (and the lines
 * that continue it), rewrites `Command failed: /long/path/eve build` as `eve build failed`, and
 * drops frames, excerpt, and trailer. Callers keep the full stderr elsewhere.
 */
export const MAX_WORKER_FAILURE_SUMMARY = 600;

const ERROR_LINE = /^\[?(?:[A-Za-z_$][\w$]*)?Error\]?(?:\s*\[[^\]]*\])?:\s*(.*)$/u;
const FRAME_LINE = /^\s+at\s+\S/u;
const TRAILER_LINE = /^Node\.js v\d/u;
const SOURCE_LOCATION_LINE = /^(?:file:\/\/\/|\/)\S+:\d+(?::\d+)?$/u;
const CARET_LINE = /^\s*\^+\s*$/u;
const COMMAND_FAILED = /^Command failed:\s*(.+)$/u;
// oxlint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;]*[A-Za-z]/gu;

export function summarizeWorkerFailure(stderr: string): string {
  const lines = stderr
    .replaceAll(ANSI, "")
    .split(/\r?\n/u)
    .map((line) => line.trimEnd());
  const errorIndex = lines.findIndex((line) => ERROR_LINE.test(line));
  const summary = errorIndex === -1 ? withoutNoise(lines) : fromThrownError(lines, errorIndex);
  const compact = (summary || stderr).replaceAll(/\s+/gu, " ").trim();
  return compact.length <= MAX_WORKER_FAILURE_SUMMARY
    ? compact
    : `${compact.slice(0, MAX_WORKER_FAILURE_SUMMARY)}…`;
}

function fromThrownError(lines: readonly string[], errorIndex: number): string {
  const message = lines[errorIndex]!.match(ERROR_LINE)![1]!.trim();
  const continuation: string[] = [];
  for (const line of lines.slice(errorIndex + 1)) {
    if (FRAME_LINE.test(line) || TRAILER_LINE.test(line)) break;
    // A nested error dump (`{ code: … }`) ends the message text.
    if (/^\s*[{}]/u.test(line)) break;
    if (line.trim() !== "" && !CARET_LINE.test(line)) continuation.push(line.trim());
  }
  const command = message.match(COMMAND_FAILED);
  if (!command) return [message, ...continuation].join(" ");
  const head = `${describeCommand(command[1]!)} failed`;
  return continuation.length === 0 ? head : `${head}: ${continuation.join(" ")}`;
}

/** No thrown error: keep the last few lines that are neither excerpt, frames, nor trailer. */
function withoutNoise(lines: readonly string[]): string {
  return lines
    .filter(
      (line) =>
        line.trim() !== "" &&
        !FRAME_LINE.test(line) &&
        !TRAILER_LINE.test(line) &&
        !SOURCE_LOCATION_LINE.test(line) &&
        !CARET_LINE.test(line),
    )
    .slice(-3)
    .join(" ");
}

/** `/vercel/eve-bench/…/node_modules/.bin/eve build --flag` → `eve build --flag`. */
function describeCommand(command: string): string {
  const [executable = "", ...rest] = command.trim().split(/\s+/u);
  const name = executable.split("/").pop() || executable;
  return [name, ...rest].join(" ");
}
