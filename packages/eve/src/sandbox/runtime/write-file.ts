import { normalizeModelPath } from "#execution/tools/file-state.js";
import {
  hasCanonicalFileWriter,
  isCanonicalSandboxPath,
  runInternalCommand,
  writeCanonicalTextFile,
} from "#sandbox/runtime/internal-shell.js";
import { resolveAbsoluteFilePath } from "#sandbox/runtime/require-sandbox.js";
import { shellQuote } from "#sandbox/runtime/shell-quote.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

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
  const { filePath, content } = args;

  const resolvedPath = await resolveAbsoluteFilePath(sandbox, filePath);
  const normalizedPath = normalizeModelPath(resolvedPath);
  const quoted = shellQuote(resolvedPath);

  if (!hasCanonicalFileWriter(sandbox)) {
    const existed =
      (await runInternalCommand(sandbox, { command: `test -e ${quoted}`, readOnly: true }))
        .exitCode === 0;
    await sandbox.writeTextFile({ content, path: resolvedPath });
    return { existed, path: normalizedPath };
  }

  const probe = await runInternalCommand(sandbox, {
    command: `if test -e ${quoted}; then printf '1\\0'; else printf '0\\0'; fi; realpath -m -z -- ${quoted} 2>/dev/null || true`,
    readOnly: true,
  });
  const { canonicalPath, existed } = parseWriteProbe(probe);
  if (canonicalPath !== undefined) {
    await writeCanonicalTextFile(sandbox, {
      content,
      evictPaths: canonicalPath === resolvedPath ? undefined : [resolvedPath],
      path: canonicalPath,
    });
  } else {
    await sandbox.writeTextFile({ content, path: resolvedPath });
  }

  return { existed, path: normalizedPath };
}

function parseWriteProbe(probe: { readonly exitCode: number; readonly stdout: string }): {
  readonly canonicalPath: string | undefined;
  readonly existed: boolean;
} {
  const parts = probe.stdout.split("\0");
  if (probe.exitCode === 0 && parts.length >= 2 && (parts[0] === "0" || parts[0] === "1")) {
    const candidate = parts[1];
    const canonicalPath =
      parts.length >= 3 &&
      parts[2] === "" &&
      candidate !== undefined &&
      isCanonicalSandboxPath(candidate)
        ? candidate
        : undefined;
    return { canonicalPath, existed: parts[0] === "1" };
  }
  return { canonicalPath: undefined, existed: probe.exitCode === 0 };
}
