import { runInternalCommand } from "#execution/sandbox/internal-shell.js";
import { resolveAbsoluteFilePath } from "#execution/sandbox/require-sandbox.js";
import { MAX_OUTPUT_BYTES } from "#execution/sandbox/truncate-output.js";
import { normalizeModelPath } from "#execution/tools/file-state.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";

export interface GlobInput {
  readonly limit?: number;
  readonly path?: string;
  readonly pattern: string;
}

export interface GlobResult {
  readonly content: string;
  readonly count: number;
  readonly path: string;
  readonly truncated: boolean;
}

export async function executeGlobOnSandbox(
  sandbox: SandboxSession,
  args: GlobInput,
): Promise<GlobResult> {
  const normalizedPath = normalizeModelPath(
    await resolveAbsoluteFilePath(sandbox, args.path ?? "."),
  );
  const effectiveLimit = Math.min(Math.max(1, args.limit ?? 100), 1000);
  let findPattern = args.pattern.replaceAll("**", "*");
  while (findPattern.startsWith("*/")) findPattern = findPattern.slice(2);
  const findMatch = findPattern.includes("/")
    ? `-path ${shellQuote(`*/${findPattern}`)}`
    : `-name ${shellQuote(findPattern)}`;
  const command = [
    "if command -v rg >/dev/null 2>&1 && {",
    "  _eve_rg=$(rg --line-number --color=never --hidden --glob '!.git/*' --max-count 1 -- '__eve_ripgrep_probe_never_matches__' /dev/null 2>&1)",
    "  _eve_rc=$?",
    '  [ -z "$_eve_rg" ] && { [ "$_eve_rc" -eq 0 ] || [ "$_eve_rc" -eq 1 ]; }',
    "}; then",
    `  rg --files --hidden --glob '!.git/*' --glob ${shellQuote(args.pattern)} ${shellQuote(normalizedPath)}`,
    "else",
    `  find ${shellQuote(normalizedPath)} -type f -not -path '*/.git/*' ${findMatch}`,
    "fi",
  ].join("\n");

  const result = await runInternalCommand(sandbox, { command });
  if (
    (result.exitCode !== 0 && result.exitCode !== 1) ||
    (result.exitCode === 1 && result.stderr.trim().length > 0)
  ) {
    const detail = result.stderr.trim() || "no stderr output";
    throw new Error(`glob failed (exit ${result.exitCode}): ${detail}\nCommand: ${command}`);
  }

  const rawLines = result.stdout.split("\n").filter((line) => line.length > 0);
  const truncatedByCount = rawLines.length > effectiveLimit;
  const paths: string[] = [];
  let outputBytes = 0;
  let truncatedByBytes = false;
  for (const line of truncatedByCount ? rawLines.slice(0, effectiveLimit) : rawLines) {
    const normalized = normalizeModelPath(line);
    const lineBytes = Buffer.byteLength(normalized, "utf8") + 1;
    if (outputBytes + lineBytes > MAX_OUTPUT_BYTES && paths.length > 0) {
      truncatedByBytes = true;
      break;
    }
    paths.push(normalized);
    outputBytes += lineBytes;
  }

  if (paths.length === 0) {
    return { content: "No files found", count: 0, path: normalizedPath, truncated: false };
  }
  const truncated = truncatedByCount || truncatedByBytes;
  const lines = truncated
    ? [
        ...paths,
        "",
        `(Results truncated: showing first ${paths.length} results out of more. Use a more specific path or pattern to narrow results.)`,
      ]
    : paths;
  return { content: lines.join("\n"), count: paths.length, path: normalizedPath, truncated };
}
