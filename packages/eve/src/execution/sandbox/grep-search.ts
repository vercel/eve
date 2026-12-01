import { runInternalCommand } from "#execution/sandbox/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";

export interface WorkspaceSandbox {
  resolvePath(path: string): string;
  run(input: {
    signal?: AbortSignal;
    command: string;
  }): PromiseLike<{ exitCode: number; stderr: string; stdout: string }>;
}

export const MAX_GREP_LIMIT = 200;
export const MAX_GREP_COMMAND_BYTES = 256 * 1024;
export const MAX_GREP_LINE_BYTES = 8 * 1024;
export const MAX_GREP_RETURN_BYTES = 64 * 1024;
export const GREP_OUTPUT_MODES = ["files_with_matches", "content", "count"] as const;

type GrepOutputMode = (typeof GREP_OUTPUT_MODES)[number];
interface GrepCommandInput {
  readonly contextLines: number;
  readonly glob: string | undefined;
  readonly ignoreCase: boolean;
  readonly limit: number;
  readonly literal: boolean;
  readonly outputMode: GrepOutputMode;
  readonly path: string;
  readonly pattern: string;
}

/**
 * Result of a `grep` search: the formatted matches, how many matched, the output mode and
 * path searched, and whether the output was truncated.
 */
export interface GrepSearchResult {
  readonly content: string;
  readonly matchCount: number;
  readonly outputMode: GrepOutputMode;
  readonly path: string;
  readonly truncated: boolean;
}

/**
 * Input to the `grep` tool: the pattern to search for and options that scope the search and
 * shape its output.
 */
export interface GrepToolInput {
  readonly context?: number;
  readonly glob?: string;
  readonly ignoreCase?: boolean;
  readonly limit?: number;
  readonly literal?: boolean;
  readonly outputMode?: GrepOutputMode;
  readonly path?: string;
  readonly pattern: string;
}

const DEFAULT_GREP_LIMIT = 50;
const MAX_ERROR_DETAIL_CHARS = 2_000;
const REGEX_META = /[\\^$.*+?()[\]{}|]/u;
const WORKSPACE_ERR = { code: 64, prefix: "__eve_grep_ws_err__:" };
const TARGET_ERR = { code: 65, prefix: "__eve_grep_target_err__:" };
const OUTSIDE_ERR = { code: 66, prefix: "__eve_grep_outside__:" };

export const shouldUseFixedStrings = (pattern: string, literal: boolean | undefined): boolean =>
  literal ?? !REGEX_META.test(pattern);
export const effectiveOutputMode = (outputMode: GrepOutputMode | undefined): GrepOutputMode =>
  outputMode ?? "files_with_matches";
export const effectiveLimit = (limit: number | undefined): number =>
  Math.min(Math.max(1, limit ?? DEFAULT_GREP_LIMIT), MAX_GREP_LIMIT);

export function assertNoParentSegments(resolved: string, requested?: string): string {
  if (
    (requested !== undefined && requested.split(/[\\/]/u).includes("..")) ||
    resolved.split("/").includes("..")
  ) {
    throw new Error("grep path must not contain '..'");
  }
  return resolved;
}

export async function executeGrepSearch(
  input: GrepToolInput,
  sandbox: WorkspaceSandbox,
  abortSignal?: AbortSignal,
): Promise<GrepSearchResult> {
  if (
    input.path === "$HOME" ||
    input.path?.startsWith("$HOME/") ||
    input.path?.startsWith("${HOME}/")
  ) {
    throw new Error(
      "grep is limited to the sandbox workspace; $HOME paths are not supported. Choose a workspace path or use read_file/glob for home-scoped files.",
    );
  }
  const workspacePath = sandbox.resolvePath("");
  const path = assertNoParentSegments(sandbox.resolvePath(input.path ?? ""), input.path);
  const outputMode = effectiveOutputMode(input.outputMode);
  const limit = effectiveLimit(input.limit);
  const commandInput: GrepCommandInput = {
    contextLines: input.context ?? 0,
    glob: input.glob,
    ignoreCase: input.ignoreCase === true,
    limit,
    literal: shouldUseFixedStrings(input.pattern, input.literal),
    outputMode,
    path,
    pattern: input.pattern,
  };
  const quotedWs = shellQuote(workspacePath);
  const lines = [
    `if ! IFS= read -r -d '' _eve_ws < <(realpath -e -z -- ${quotedWs} 2>/dev/null) || [ -z "$_eve_ws" ]; then`,
    `  _eve_err=$(realpath -e -z -- ${quotedWs} 2>&1)`,
    `  printf '${WORKSPACE_ERR.prefix}%s\\n' "$_eve_err" >&2`,
    `  exit ${WORKSPACE_ERR.code}`,
    "fi",
  ];
  if (path === workspacePath) {
    lines.push('_eve_target="$_eve_ws"');
  } else {
    const quotedTarget = shellQuote(path);
    lines.push(
      `if ! IFS= read -r -d '' _eve_target < <(realpath -e -z -- ${quotedTarget} 2>/dev/null) || [ -z "$_eve_target" ]; then`,
      `  _eve_err=$(realpath -e -z -- ${quotedTarget} 2>&1)`,
      `  printf '${TARGET_ERR.prefix}%s\\n' "$_eve_err" >&2`,
      `  exit ${TARGET_ERR.code}`,
      "fi",
      'if [[ "$_eve_ws" != "/" && "$_eve_target" != "$_eve_ws" && "$_eve_target" != "$_eve_ws/"* ]]; then',
      `  printf '${OUTSIDE_ERR.prefix}%s\\0%s\\0' "$_eve_ws" "$_eve_target" >&2`,
      `  exit ${OUTSIDE_ERR.code}`,
      "fi",
    );
  }
  lines.push(formatSearchPipeline(commandInput, '"$_eve_target"'));

  const result = await runInternalCommand(sandbox, {
    signal: abortSignal,
    command: lines.join("\n"),
  });
  if (result.exitCode === WORKSPACE_ERR.code && result.stderr.startsWith(WORKSPACE_ERR.prefix)) {
    const detail = result.stderr.slice(WORKSPACE_ERR.prefix.length).trim() || "no command output";
    throw new Error(
      `sandbox workspace could not be resolved: ${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}`,
    );
  }
  if (result.exitCode === TARGET_ERR.code && result.stderr.startsWith(TARGET_ERR.prefix)) {
    const detail = result.stderr.slice(TARGET_ERR.prefix.length).trim() || "no command output";
    throw new Error(`grep path could not be resolved: ${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}`);
  }
  if (result.exitCode === OUTSIDE_ERR.code && result.stderr.startsWith(OUTSIDE_ERR.prefix)) {
    const [workspace, real] = result.stderr.slice(OUTSIDE_ERR.prefix.length).split("\0");
    throw new Error(`grep path resolves outside the workspace ${workspace}: ${real}`);
  }

  const commandOutput = truncateUtf8(result.stdout, MAX_GREP_COMMAND_BYTES);
  const commandTruncated = commandOutput.truncated;
  if (
    (result.exitCode !== 0 &&
      result.exitCode !== 1 &&
      !(result.exitCode === 141 && commandTruncated)) ||
    (result.exitCode === 1 && result.stderr.trim().length > 0)
  ) {
    const detail = result.stderr.trim() || commandOutput.value.trim() || "no command output";
    throw new Error(
      `grep failed (exit ${result.exitCode}): ${truncateUtf8(detail, MAX_GREP_LINE_BYTES).value}`,
    );
  }
  return processGrepOutput({
    commandTruncated,
    contextLines: input.context ?? 0,
    limit,
    outputMode,
    path,
    stdout: commandOutput.value,
  });
}

export const buildSearchCommand = (input: GrepCommandInput): string =>
  formatSearchPipeline(input, shellQuote(input.path));
export const buildRipgrepCommand = (input: GrepCommandInput): string =>
  formatRipgrepCommand(input, shellQuote(input.path));
export const buildPosixGrepCommand = (input: GrepCommandInput): string =>
  formatPosixGrepCommand(input, shellQuote(input.path));

function formatSearchPipeline(input: GrepCommandInput, target: string): string {
  return [
    "set -o pipefail",
    "{",
    "  if command -v rg >/dev/null 2>&1; then",
    `    ${formatRipgrepCommand(input, target)}`,
    "  else",
    `    ${formatPosixGrepCommand(input, target)}`,
    "  fi",
    `} 2> >({ head -c ${MAX_GREP_LINE_BYTES}; cat >/dev/null; } >&2) | head -c ${MAX_GREP_COMMAND_BYTES + 1}`,
  ].join("\n");
}

function formatRipgrepCommand(input: GrepCommandInput, target: string): string {
  const parts = ["rg", "--hidden", "--glob", shellQuote("!.git/*")];
  if (input.ignoreCase) parts.push("--ignore-case");
  if (input.literal) parts.push("--fixed-strings");
  if (input.glob !== undefined) parts.push("--glob", shellQuote(input.glob));
  if (input.outputMode === "files_with_matches")
    parts.push("--files-with-matches", "--max-count", "1");
  else if (input.outputMode === "count") parts.push("--count", "--with-filename");
  else {
    parts.push("--line-number", "--with-filename", "--json");
    if (input.contextLines > 0) parts.push("--context", String(input.contextLines));
    parts.push("--max-count", String(input.limit + 1));
  }
  return [...parts, "-e", shellQuote(input.pattern), target].join(" ");
}

function formatPosixGrepCommand(input: GrepCommandInput, target: string): string {
  const parts = ["grep", "-r", "--exclude-dir=.git"];
  if (input.ignoreCase) parts.push("-i");
  parts.push(input.literal ? "-F" : "-E");
  if (input.glob !== undefined) parts.push(`--include=${shellQuote(input.glob)}`);
  if (input.outputMode === "files_with_matches") parts.push("-l");
  else if (input.outputMode === "count") parts.push("-c", "-H");
  else {
    parts.push("-n", "-H", "-Z");
    if (input.contextLines > 0) parts.push("-C", String(input.contextLines));
    parts.push("-m", String(input.limit + 1));
  }
  return [...parts, "-e", shellQuote(input.pattern), target].join(" ");
}

export function processGrepOutput(input: {
  readonly commandTruncated?: boolean;
  readonly contextLines?: number;
  readonly limit: number;
  readonly outputMode: GrepOutputMode;
  readonly path: string;
  readonly stdout: string;
}): GrepSearchResult {
  const rawLines = input.stdout.split("\n");
  const lines: string[] = [];
  const notice = `\n\n[Output truncated. Narrow path or glob, or lower context.]`;
  const contentBudget = MAX_GREP_RETURN_BYTES - Buffer.byteLength(notice);
  let contentBytes = 0;
  let matchCount = 0;
  let returnedRows = 0;
  let previousLocation: { path: string; number: number } | undefined;
  let truncated = input.commandTruncated === true;

  const appendLine = (line: string): boolean => {
    const added = Buffer.byteLength(line) + (lines.length === 0 ? 0 : 1);
    if (contentBytes + added > contentBudget) return false;
    lines.push(line);
    contentBytes += added;
    return true;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    if (rawLine.length === 0 && i === rawLines.length - 1) continue;
    if (rawLine === "--") {
      if (lines.length > 0 && !appendLine(rawLine)) {
        truncated = true;
        break;
      }
      continue;
    }
    let line = rawLine;
    let isMatch = input.outputMode !== "content";
    if (input.outputMode === "content") {
      const normalized = normalizeContentLine(
        rawLine,
        input.commandTruncated === true && i === rawLines.length - 1,
      );
      if (normalized.skip) continue;
      if ((input.contextLines ?? 0) > 0 && normalized.location !== undefined) {
        if (
          previousLocation &&
          (previousLocation.path !== normalized.location.path ||
            normalized.location.number > previousLocation.number + 1)
        ) {
          if (!appendLine("--")) {
            truncated = true;
            break;
          }
        }
        previousLocation = normalized.location;
      }
      line = normalized.line;
      isMatch = normalized.isMatch;
    }
    let counted = 0;
    if (input.outputMode === "count") {
      const sep = line.lastIndexOf(":");
      const n = sep === -1 ? 0 : Number(line.slice(sep + 1));
      counted = Number.isFinite(n) && n > 0 ? n : 0;
      if (counted === 0) continue;
    }
    if (returnedRows >= input.limit) {
      truncated = true;
      break;
    }
    const bounded = truncateUtf8(line, MAX_GREP_LINE_BYTES);
    if (bounded.truncated) truncated = true;
    if (!appendLine(bounded.value)) {
      truncated = true;
      break;
    }
    returnedRows++;
    if (input.outputMode === "count") matchCount += counted;
    else if (isMatch) matchCount++;
  }

  if (lines.length === 0) {
    return {
      content: truncated ? notice.trimStart() : "No matches found",
      matchCount: 0,
      outputMode: input.outputMode,
      path: input.path,
      truncated,
    };
  }
  return {
    content: lines.join("\n") + (truncated ? notice : ""),
    matchCount,
    outputMode: input.outputMode,
    path: input.path,
    truncated,
  };
}

function normalizeContentLine(
  line: string,
  partial = false,
): { isMatch: boolean; line: string; skip?: boolean; location?: { path: string; number: number } } {
  if (line.startsWith("{")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch (error) {
      if (partial) return partialContentLine(line);
      throw error;
    }
    if (record !== null && typeof record === "object" && "type" in record && "data" in record) {
      if (record.type !== "match" && record.type !== "context") {
        return { isMatch: false, line: "", skip: true };
      }
      const data = record.data as {
        path: { text?: string; bytes?: string };
        lines: { text?: string; bytes?: string };
        line_number: number;
      };
      const sep = record.type === "match" ? ":" : "-";
      const content = (
        data.lines.text ?? Buffer.from(data.lines.bytes ?? "", "base64").toString("utf8")
      ).replace(/\n$/u, "");
      const path = data.path.text ?? Buffer.from(data.path.bytes ?? "", "base64").toString("utf8");
      return {
        isMatch: record.type === "match",
        line: `${path}${sep}${data.line_number}${sep}${content}`,
        location: { path, number: data.line_number },
      };
    }
  }
  const sep = line.lastIndexOf("\0");
  if (sep === -1) return { isMatch: false, line };
  const path = line.slice(0, sep);
  const body = line.slice(sep + 1);
  const match = /^(\d+)([:-])(.*)$/u.exec(body);
  return match === null
    ? { isMatch: false, line: `${path}:${body}` }
    : { isMatch: match[2] === ":", line: `${path}${match[2]}${match[1]}${match[2]}${match[3]}` };
}

function partialContentLine(line: string) {
  const type = /^\s*\{\s*"type"\s*:\s*"(match|context)"/u.exec(line)?.[1];
  if (type === undefined) return { isMatch: false, line: "", skip: true };
  const field = (name: "path" | "lines"): string | undefined => {
    const m = new RegExp(
      `"${name}"\\s*:\\s*\\{\\s*"(text|bytes)"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`,
      "u",
    ).exec(line);
    if (m === null) return undefined;
    const raw = m[2]!.slice(0, MAX_GREP_LINE_BYTES);
    for (let trim = 0; trim <= 6 && trim <= raw.length; trim++) {
      try {
        const value: string = JSON.parse(`"${raw.slice(0, raw.length - trim)}"`);
        return m[1] === "bytes" ? Buffer.from(value, "base64").toString("utf8") : value;
      } catch {}
    }
    return undefined;
  };
  const number = /"line_number"\s*:\s*(\d+)/u.exec(line)?.[1];
  return {
    isMatch: type === "match",
    line: `${field("path") ?? "[path truncated]"}:${number ?? "[position truncated]"}:${field("lines") ?? "[line preview truncated]"}`,
  };
}

function truncateUtf8(value: string, maxBytes: number): { truncated: boolean; value: string } {
  if (Buffer.byteLength(value) <= maxBytes) return { truncated: false, value };
  let bytes = 0;
  let bounded = "";
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch);
    if (bytes + chBytes > maxBytes) break;
    bounded += ch;
    bytes += chBytes;
  }
  return { truncated: true, value: bounded };
}
