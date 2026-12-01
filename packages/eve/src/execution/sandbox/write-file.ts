import { runInternalCommand, statSandboxPath } from "#execution/sandbox/internal-shell.js";
import { resolveAbsoluteFilePath } from "#execution/sandbox/require-sandbox.js";
import { normalizeModelPath } from "#execution/tools/file-state.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";

export interface WriteFileInput {
  readonly content: string;
  readonly filePath: string;
}

export interface WriteFileResult {
  readonly existed: boolean;
  readonly path: string;
}

export async function executeWriteFileOnSandbox(
  sandbox: SandboxSession,
  args: WriteFileInput,
): Promise<WriteFileResult> {
  const resolvedPath = await resolveAbsoluteFilePath(sandbox, args.filePath);
  const stat = await statSandboxPath(sandbox, resolvedPath);
  const existed =
    stat === undefined
      ? (await runInternalCommand(sandbox, { command: `test -e ${shellQuote(resolvedPath)}` }))
          .exitCode === 0
      : stat !== null;
  await sandbox.writeTextFile({ content: args.content, path: resolvedPath });
  return { existed, path: normalizeModelPath(resolvedPath) };
}
