export const MAX_WORKER_FAILURE_SUMMARY = 600;

const ERROR_LINE = /^\[?(?:[A-Za-z_$][\w$]*)?Error\]?(?:\s*\[[^\]]*\])?:\s*(.*)$/u;
const FRAME_LINE = /^\s+at\s+\S/u;
const TRAILER_LINE = /^Node\.js v\d/u;
const SOURCE_LOCATION_LINE = /^(?:file:\/\/\/|\/)\S+:\d+(?::\d+)?$/u;
const CARET_LINE = /^\s*\^+\s*$/u;
const COMMAND_FAILED = /^Command failed:\s*(.+)$/u;
// oxlint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;]*[A-Za-z]/gu;

/**
 * Distills a crashed benchmark worker's stderr into a one-line cause. Node prints an uncaught
 * error as a source excerpt, the `Error: …` message, `at` frames, and a `Node.js vX` trailer; this
 * keeps the thrown message and the lines that continue it, rewrites `Command failed: /long/path/eve
 * build` as `eve build failed`, and drops the rest. Without a thrown error it keeps the last three
 * meaningful lines. Callers keep the full stderr elsewhere.
 */
export function summarizeWorkerFailure(stderr: string): string {
  const lines = stderr
    .replaceAll(ANSI, "")
    .split(/\r?\n/u)
    .map((line) => line.trimEnd());
  const errorIndex = lines.findIndex((line) => ERROR_LINE.test(line));
  const summary =
    errorIndex === -1
      ? lines
          .filter(
            (line) =>
              line.trim() !== "" &&
              ![FRAME_LINE, TRAILER_LINE, SOURCE_LOCATION_LINE, CARET_LINE].some((noise) =>
                noise.test(line),
              ),
          )
          .slice(-3)
          .join(" ")
      : fromThrownError(lines, errorIndex);
  const compact = (summary || stderr).replaceAll(/\s+/gu, " ").trim();
  return compact.length <= MAX_WORKER_FAILURE_SUMMARY
    ? compact
    : `${compact.slice(0, MAX_WORKER_FAILURE_SUMMARY)}…`;
}

function fromThrownError(lines: readonly string[], errorIndex: number): string {
  const message = lines[errorIndex]!.match(ERROR_LINE)![1]!.trim();
  const continuation: string[] = [];
  for (const line of lines.slice(errorIndex + 1)) {
    if (FRAME_LINE.test(line) || TRAILER_LINE.test(line) || /^\s*[{}]/u.test(line)) break;
    if (line.trim() !== "" && !CARET_LINE.test(line)) continuation.push(line.trim());
  }
  const command = message.match(COMMAND_FAILED);
  if (!command) return [message, ...continuation].join(" ");
  const [executable = "", ...rest] = command[1]!.trim().split(/\s+/u);
  const head = `${[executable.split("/").pop() || executable, ...rest].join(" ")} failed`;
  return continuation.length === 0 ? head : `${head}: ${continuation.join(" ")}`;
}
