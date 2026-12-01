import { posix } from "node:path";

import {
  getConnectionFastPaths,
  withSessionFastPaths,
  type InternalCommandOptions,
} from "#execution/sandbox/internal-shell.js";
import { bufferToStream, streamToBuffer } from "#execution/sandbox/stream-utils.js";
import { runBoundedProcess } from "#execution/sandbox/transport.js";
import { WORKSPACE_ROOT } from "#runtime/workspace/types.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type {
  SandboxReadTextFileOptions,
  SandboxRunOptions,
  SandboxSession,
  SandboxSpawnOptions,
} from "#shared/sandbox-session.js";

const MAX_INTERNAL_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Tells agent-aware CLIs (such as `vercel`) that an automated agent runs
 * the command, so they skip interactive prompts. Providers apply it beneath
 * environment-level and per-call env so authors can override it.
 */
export const SANDBOX_AGENT_ENV: Readonly<Record<string, string>> = { AI_AGENT: "eve" };

export function createConnectionSession<Extensions extends object>(
  connection: SandboxConnection<Extensions>,
): SandboxSession & Extensions {
  const workspaceRoot = connection.workspaceRoot ?? WORKSPACE_ROOT;
  if (!posix.isAbsolute(workspaceRoot)) {
    throw new Error(
      `Sandbox connection workspaceRoot must be an absolute path, but received "${workspaceRoot}".`,
    );
  }
  const resolveSandboxPath = (path: string) => posix.resolve(workspaceRoot, path);
  const read = (options: { readonly signal?: AbortSignal; readonly path: string }) =>
    connection.readFile({ signal: options.signal, path: resolveSandboxPath(options.path) });
  const readBytes = async (options: { readonly signal?: AbortSignal; readonly path: string }) => {
    const content = await read(options);
    if (content === null) return null;
    return ArrayBuffer.isView(content) ? Buffer.from(content) : await streamToBuffer(content);
  };
  const write = (
    options: { readonly signal?: AbortSignal; readonly path: string },
    content: Uint8Array,
  ) =>
    connection.writeFiles({
      signal: options.signal,
      files: [{ content, path: resolveSandboxPath(options.path) }],
    });
  const spawn = async (options: SandboxSpawnOptions) => {
    const proc = await connection.spawn({
      signal: options.signal,
      stdin: options.stdin,
      command: options.command,
      env: options.env ?? {},
      workingDirectory: resolveSandboxPath(options.workingDirectory ?? "."),
    });
    if (options.stdin === true && proc.stdin === undefined) {
      await Promise.resolve(proc.kill()).catch(() => undefined);
      throw new Error("This sandbox provider does not support `stdin` on spawn.");
    }
    return proc;
  };
  const fastPaths = getConnectionFastPaths(connection);
  const runViaSpawn = async (options: SandboxRunOptions, maxOutputBytes?: number) =>
    await runBoundedProcess(await spawn(options), maxOutputBytes);

  const session: SandboxSession = {
    resolvePath: resolveSandboxPath,
    run: (options) =>
      fastPaths?.runLogin !== undefined
        ? fastPaths.runLogin({
            command: options.command,
            env: options.env ?? {},
            signal: options.signal,
            workingDirectory: resolveSandboxPath(options.workingDirectory ?? "."),
          })
        : runViaSpawn(options),
    spawn,
    async readFile(options) {
      const content = await read(options);
      if (content === null || !ArrayBuffer.isView(content)) return content;
      return bufferToStream(new Uint8Array(content.buffer, content.byteOffset, content.byteLength));
    },
    readBinaryFile: readBytes,
    async readTextFile(options) {
      validateReadTextFileOptions(options);
      const content = await readBytes(options);
      if (content === null) return null;
      const encoding = options.encoding ?? "utf-8";
      const decoded =
        encoding === "utf-8" || encoding === "utf8"
          ? new TextDecoder("utf-8", { fatal: true }).decode(content)
          : Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString(
              encoding as BufferEncoding,
            );
      return applyLineRange(decoded, options);
    },
    writeFile: async (options) => write(options, await streamToBuffer(options.content)),
    writeBinaryFile: (options) => write(options, Buffer.from(options.content)),
    writeTextFile: (options) =>
      write(options, Buffer.from(options.content, (options.encoding ?? "utf-8") as BufferEncoding)),
    writeFiles: (options) =>
      connection.writeFiles({
        signal: options.signal,
        files: options.files.map((file) => ({
          content: file.content,
          path: resolveSandboxPath(file.path),
        })),
      }),
    removePath: (options) =>
      connection.removePath({
        signal: options.signal,
        force: options.force,
        path: resolveSandboxPath(options.path),
        recursive: options.recursive,
      }),
  };

  const extensions: object = connection.extensions ?? {};
  const collisions = Object.keys(extensions).filter(
    (key) => Object.hasOwn(session, key) || key === "delete" || key === "stop",
  );
  if (collisions.length > 0) {
    throw new Error(
      `Sandbox connection extensions cannot replace the session members eve provides: ${collisions.join(", ")}. Rename them.`,
    );
  }
  const combined = { ...extensions, ...session } as SandboxSession & Extensions;
  for (const [label, root] of [
    ["jobsRoot", fastPaths?.jobsRoot],
    ["skillsRoot", fastPaths?.skillsRoot],
  ] as const) {
    if (root !== undefined && !posix.isAbsolute(root)) {
      throw new Error(
        `Sandbox connection ${label} must be an absolute path, but received "${root}".`,
      );
    }
  }
  const resolveMaxBytes = (requested: number | undefined) =>
    requested === undefined
      ? MAX_INTERNAL_COMMAND_OUTPUT_BYTES
      : Math.min(Math.max(1, Math.floor(requested)), MAX_INTERNAL_COMMAND_OUTPUT_BYTES);

  withSessionFastPaths(combined, {
    ...(fastPaths?.jobsRoot !== undefined && { jobsRoot: fastPaths.jobsRoot }),
    runFast: async (options: InternalCommandOptions) => {
      if (fastPaths?.runFast !== undefined) {
        const result = await fastPaths.runFast({
          command: options.command,
          env: options.env ?? {},
          signal: options.signal,
          workingDirectory: resolveSandboxPath(options.workingDirectory ?? "."),
        });
        if (options.maxOutputBytes !== undefined) {
          const maxBytes = resolveMaxBytes(options.maxOutputBytes);
          if (
            Buffer.byteLength(result.stdout) > maxBytes ||
            Buffer.byteLength(result.stderr) > maxBytes
          ) {
            throw new Error(`Sandbox internal command output exceeded the ${maxBytes}-byte limit.`);
          }
        }
        return result;
      }
      return await runViaSpawn(options, resolveMaxBytes(options.maxOutputBytes));
    },
    ...(fastPaths?.skillsRoot !== undefined && { skillsRoot: fastPaths.skillsRoot }),
    ...(fastPaths?.spawnBounded !== undefined && {
      spawnBounded: (options) =>
        fastPaths.spawnBounded!({
          command: options.command,
          env: options.env ?? {},
          signal: options.signal,
          workingDirectory: resolveSandboxPath(options.workingDirectory ?? "."),
        }),
    }),
  });
  return combined;
}

function validateReadTextFileOptions({ startLine, endLine }: SandboxReadTextFileOptions): void {
  if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
    throw new Error("startLine must be a positive integer (1-based).");
  }
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) {
    throw new Error("endLine must be a positive integer (1-based).");
  }
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new Error("startLine must not be greater than endLine.");
  }
}

function applyLineRange(content: string, options: SandboxReadTextFileOptions): string {
  if (options.startLine === undefined && options.endLine === undefined) return content;
  const lines = content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+/g) ?? [];
  const startLine = options.startLine ?? 1;
  if (startLine > lines.length) return "";
  return lines
    .slice(startLine - 1, Math.min(options.endLine ?? lines.length, lines.length))
    .join("");
}
