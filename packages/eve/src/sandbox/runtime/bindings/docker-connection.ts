import { randomUUID } from "node:crypto";
import { dirname as posixDirname } from "node:path/posix";

import type { DockerCli, DockerProcess } from "#sandbox/runtime/bindings/docker-cli.js";
import { stopDockerContainerIfRunning } from "#sandbox/runtime/bindings/docker-container.js";
import {
  getDockerNetworkPolicy,
  setDockerNetworkPolicy,
} from "#sandbox/runtime/bindings/docker-network.js";
import { expectDockerSuccess } from "#sandbox/runtime/bindings/docker-utils.js";
import { loginShellExecArgs, withConnectionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";
import { streamToBuffer } from "#sandbox/runtime/stream-utils.js";
import type { DockerSandboxSession } from "#public/sandbox/docker.js";
import type { SandboxConnection } from "#public/sandbox/provider.js";

export type DockerSandboxExtensions = Pick<
  DockerSandboxSession,
  "getNetworkPolicy" | "setNetworkPolicy"
>;

const DOCKER_SPAWN_PID_FILE_PREFIX = "/tmp/.eve-sbx-spawn-";

const DOCKER_KILL_TREE_SCRIPT = [
  'pid_file="$1"',
  'target="$(cat "$pid_file" 2>/dev/null)" || exit 0',
  '[ -n "$target" ] || exit 0',
  "kill_tree() {",
  '  local parent="$1" dir child ppid line',
  "  for dir in /proc/[0-9]*; do",
  '    child="${dir#/proc/}"',
  '    ppid=""',
  "    while IFS= read -r line; do",
  '      case "$line" in',
  '        PPid:*) ppid="${line#PPid:}"; ppid="${ppid//[^0-9]/}"; break ;;',
  "      esac",
  '    done < "$dir/status" 2>/dev/null',
  '    [ "$ppid" = "$parent" ] && kill_tree "$child"',
  "  done",
  '  kill -9 "$parent" 2>/dev/null',
  "}",
  'kill_tree "$target"',
  'rm -f "$pid_file"',
  "exit 0",
].join("\n");

const DOCKER_READ_MISSING_EXIT_CODE = 43;
const DOCKER_READ_STDERR_MAX_BYTES = 4096;
const DOCKER_WRITE_BATCH_MAX_FILE_BYTES = 64 * 1024;
const DOCKER_WRITE_BATCH_MAX_SCRIPT_BYTES = 96 * 1024;
const DOCKER_WRITE_BATCH_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

type DockerWriteOperation =
  | {
      readonly content: Uint8Array;
      readonly kind: "single";
      readonly path: string;
    }
  | {
      readonly files: readonly { readonly content: Uint8Array; readonly path: string }[];
      readonly kind: "batch";
      readonly payload: Buffer;
      readonly script: string;
    };

function buildDockerWriteOperations(
  files: readonly { readonly content: Uint8Array; readonly path: string }[],
): DockerWriteOperation[] {
  const operations: DockerWriteOperation[] = [];
  let batchFiles: { readonly content: Uint8Array; readonly path: string }[] = [];
  let lines: string[] = ["set -e"];
  let stdinLines: string[] = [];
  let createdDirs = new Set<string>();
  let scriptBytes = Buffer.byteLength("set -e\n");
  let payloadBytes = 0;

  const flush = () => {
    if (batchFiles.length === 0) return;
    if (batchFiles.length === 1) {
      const only = batchFiles[0]!;
      operations.push({ content: only.content, kind: "single", path: only.path });
    } else {
      operations.push({
        files: batchFiles,
        kind: "batch",
        payload:
          stdinLines.length === 0 ? Buffer.alloc(0) : Buffer.from(`${stdinLines.join("\n")}\n`),
        script: lines.join("\n"),
      });
    }
    batchFiles = [];
    lines = ["set -e"];
    stdinLines = [];
    createdDirs = new Set<string>();
    scriptBytes = Buffer.byteLength("set -e\n");
    payloadBytes = 0;
  };

  for (const file of files) {
    if (file.content.byteLength > DOCKER_WRITE_BATCH_MAX_FILE_BYTES) {
      flush();
      operations.push({ content: file.content, kind: "single", path: file.path });
      continue;
    }
    const dir = posixDirname(file.path);
    const quotedPath = shellQuote(file.path);
    const writeLine =
      file.content.byteLength === 0
        ? `: > ${quotedPath}`
        : `IFS= read -r _eve_b64 && printf '%s' "$_eve_b64" | base64 -d > ${quotedPath}`;
    const mkdirLine = createdDirs.has(dir) ? undefined : `mkdir -p ${shellQuote(dir)}`;
    const encoded =
      file.content.byteLength === 0
        ? undefined
        : Buffer.from(
            file.content.buffer,
            file.content.byteOffset,
            file.content.byteLength,
          ).toString("base64");
    const addedScriptBytes =
      (mkdirLine === undefined ? 0 : Buffer.byteLength(mkdirLine) + 1) +
      Buffer.byteLength(writeLine) +
      1;
    const addedPayloadBytes = encoded === undefined ? 0 : encoded.length + 1;

    if (
      batchFiles.length > 0 &&
      (scriptBytes + addedScriptBytes > DOCKER_WRITE_BATCH_MAX_SCRIPT_BYTES ||
        payloadBytes + addedPayloadBytes > DOCKER_WRITE_BATCH_MAX_PAYLOAD_BYTES)
    ) {
      flush();
    }

    if (!createdDirs.has(dir)) {
      const dirLine = `mkdir -p ${shellQuote(dir)}`;
      createdDirs.add(dir);
      lines.push(dirLine);
      scriptBytes += Buffer.byteLength(dirLine) + 1;
    }
    lines.push(writeLine);
    scriptBytes += Buffer.byteLength(writeLine) + 1;
    if (encoded !== undefined) {
      stdinLines.push(encoded);
      payloadBytes += addedPayloadBytes;
    }
    batchFiles.push(file);
  }

  flush();
  return operations;
}

async function openDockerReadStream(
  child: DockerProcess,
  action: string,
): Promise<ReadableStream<Uint8Array> | null> {
  const stderr = streamToBuffer(child.stderr, { maxBytes: DOCKER_READ_STDERR_MAX_BYTES }).catch(
    () => Buffer.alloc(0),
  );
  const failure = async (exitCode: number) => {
    const detail = (await stderr).toString("utf8").trim() || `exit code ${exitCode}`;
    return new Error(`Failed to ${action}: ${detail}`);
  };
  const reader = child.stdout.getReader();
  let first = await reader.read();
  while (!first.done && first.value.byteLength === 0) first = await reader.read();
  if (first.done) {
    const { exitCode } = await child.wait();
    if (exitCode === DOCKER_READ_MISSING_EXIT_CODE) return null;
    if (exitCode !== 0) throw await failure(exitCode);
    return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  }
  let pending: Uint8Array | undefined = first.value;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pending !== undefined) {
        controller.enqueue(pending);
        pending = undefined;
        return;
      }
      const next = await reader.read();
      if (!next.done) {
        controller.enqueue(next.value);
        return;
      }
      const { exitCode } = await child.wait();
      if (exitCode === 0) controller.close();
      else controller.error(await failure(exitCode));
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      await child.kill();
    },
  });
}

export function createDockerConnection(input: {
  readonly cli: DockerCli;
  readonly containerIdentity: string;
}): SandboxConnection<DockerSandboxExtensions> {
  const { cli, containerIdentity } = input;

  async function killSpawnTree(pidFilePath: string): Promise<void> {
    await cli
      .run([
        "exec",
        containerIdentity,
        "bash",
        "-c",
        DOCKER_KILL_TREE_SCRIPT,
        "eve-kill-tree",
        pidFilePath,
      ])
      .catch(() => {});
  }

  const connection: SandboxConnection<DockerSandboxExtensions> = {
    extensions: {
      getNetworkPolicy: () => getDockerNetworkPolicy(cli, containerIdentity),
      setNetworkPolicy: (policy) => setDockerNetworkPolicy(cli, containerIdentity, policy),
    },
    async spawn(options) {
      const args = [
        "exec",
        ...(options.stdin === true ? ["-i"] : []),
        "-w",
        options.workingDirectory,
      ];
      for (const [key, value] of Object.entries(options.env)) {
        args.push("-e", `${key}=${value}`);
      }
      const pidFilePath = `${DOCKER_SPAWN_PID_FILE_PREFIX}${randomUUID()}.pid`;
      const loginCommand = `bash ${loginShellExecArgs(options.command).map(shellQuote).join(" ")}`;
      const wrapped =
        `echo "$$" > ${shellQuote(pidFilePath)}; ` +
        `${loginCommand}; ` +
        `status=$?; rm -f ${shellQuote(pidFilePath)}; exit $status`;
      args.push(containerIdentity, "bash", "-c", wrapped);

      const child = cli.stream(args, { signal: options.signal, stdin: options.stdin });
      options.signal?.addEventListener("abort", () => void killSpawnTree(pidFilePath), {
        once: true,
      });

      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        async wait() {
          return await child.wait();
        },
        async kill() {
          await killSpawnTree(pidFilePath);
          await child.kill();
        },
      };
    },
    async readFile(options) {
      const quoted = shellQuote(options.path);
      const pidFilePath = `${DOCKER_SPAWN_PID_FILE_PREFIX}${randomUUID()}.pid`;
      const quotedPidFile = shellQuote(pidFilePath);
      const child = cli.stream(
        [
          "exec",
          containerIdentity,
          "sh",
          "-c",
          `[ -e ${quoted} ] || exit 43; echo "$$" > ${quotedPidFile}; ` +
            `cat ${quoted}; status=$?; rm -f ${quotedPidFile}; exit $status`,
        ],
        { signal: options.signal },
      );
      return await openDockerReadStream(
        {
          ...child,
          async kill() {
            await killSpawnTree(pidFilePath);
            await child.kill();
          },
        },
        `read "${options.path}" from sandbox container`,
      );
    },
    async removePath(options) {
      const flags = `${options.recursive === true ? "r" : ""}${options.force === true ? "f" : ""}`;
      const args = [
        "exec",
        containerIdentity,
        "rm",
        ...(flags.length > 0 ? [`-${flags}`] : []),
        "--",
        options.path,
      ];
      const result = await cli.run(args, { signal: options.signal });
      expectDockerSuccess(result, `remove "${options.path}" from sandbox container`);
    },
    stop: () => stopDockerContainerIfRunning(cli, containerIdentity),
    async writeFiles(options) {
      for (const operation of buildDockerWriteOperations(options.files)) {
        if (operation.kind === "single") {
          const result = await cli.run(
            [
              "exec",
              "-i",
              containerIdentity,
              "sh",
              "-c",
              `mkdir -p ${shellQuote(posixDirname(operation.path))} && cat > ${shellQuote(operation.path)}`,
            ],
            { signal: options.signal, stdin: operation.content },
          );
          expectDockerSuccess(result, `write "${operation.path}" into sandbox container`);
          continue;
        }
        const result = await cli.run(
          ["exec", "-i", containerIdentity, "sh", "-c", operation.script],
          { signal: options.signal, stdin: operation.payload },
        );
        expectDockerSuccess(
          result,
          `write ${operation.files.length} files into sandbox container (starting at "${operation.files[0]!.path}")`,
        );
      }
    },
  };

  return withConnectionFastPaths(connection, {
    async runFast(options) {
      const args = ["exec", "-w", options.workingDirectory];
      for (const [key, value] of Object.entries(options.env)) {
        args.push("-e", `${key}=${value}`);
      }
      args.push(containerIdentity, "bash", "--noprofile", "--norc", "-c");
      if (options.signal === undefined) {
        const result = await cli.run([...args, options.command]);
        return { exitCode: result.exitCode, stderr: result.stderr, stdout: result.stdout };
      }
      const pidFilePath = `${DOCKER_SPAWN_PID_FILE_PREFIX}${randomUUID()}.pid`;
      const quotedPidFile = shellQuote(pidFilePath);
      const wrapped =
        `echo "$$" > ${quotedPidFile}; ` +
        `(eval ${shellQuote(options.command)}); ` +
        `status=$?; rm -f ${quotedPidFile}; exit $status`;
      const onAbort = () => void killSpawnTree(pidFilePath);
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await cli.run([...args, wrapped], { signal: options.signal });
        return { exitCode: result.exitCode, stderr: result.stderr, stdout: result.stdout };
      } finally {
        options.signal.removeEventListener("abort", onAbort);
      }
    },
  });
}
