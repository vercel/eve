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
const DOCKER_WRITE_BATCH_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const TAR_BLOCK_SIZE = 512;

interface DockerWriteBatch {
  readonly files: readonly { readonly content: Uint8Array; readonly path: string }[];
  readonly payload: Buffer;
}

function writeOctalField(header: Buffer, offset: number, length: number, value: number): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  header.write(octal.slice(-(length - 1)), offset, length - 1, "ascii");
  header[offset + length - 1] = 0;
}

function writeTarHeader(
  name: string,
  size: number,
  typeflag: string,
  mode: number,
  prefix = "",
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  header.write("ustar", 257, 5, "ascii");
  header[262] = 0;
  header.write("00", 263, 2, "ascii");
  if (prefix.length > 0) {
    header.write(prefix, 345, Math.min(Buffer.byteLength(prefix), 155), "utf8");
  }
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) checksum += header[i]!;
  const checksumStr = checksum.toString(8).padStart(6, "0");
  header.write(checksumStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padTarBlock(content: Buffer): Buffer {
  const remainder = content.byteLength % TAR_BLOCK_SIZE;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(TAR_BLOCK_SIZE - remainder);
}

function encodeTarEntry(
  tarPath: string,
  content: Uint8Array,
  typeflag: string,
  mode: number,
): Buffer[] {
  const body = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  const nameBytes = Buffer.byteLength(tarPath, "utf8");
  if (nameBytes <= 100) {
    return [writeTarHeader(tarPath, body.byteLength, typeflag, mode), body, padTarBlock(body)];
  }
  const slash = tarPath.lastIndexOf("/");
  if (slash > 0) {
    const prefix = tarPath.slice(0, slash);
    const name = tarPath.slice(slash + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return [
        writeTarHeader(name, body.byteLength, typeflag, mode, prefix),
        body,
        padTarBlock(body),
      ];
    }
  }
  const longNameBody = Buffer.concat([Buffer.from(tarPath, "utf8"), Buffer.from([0])]);
  return [
    writeTarHeader("././@LongLink", longNameBody.byteLength, "L", 0o644),
    longNameBody,
    padTarBlock(longNameBody),
    writeTarHeader(tarPath.slice(0, 100), body.byteLength, typeflag, mode),
    body,
    padTarBlock(body),
  ];
}

function buildDockerWriteBatches(
  files: readonly { readonly content: Uint8Array; readonly path: string }[],
): DockerWriteBatch[] {
  const batches: DockerWriteBatch[] = [];
  let batchFiles: { readonly content: Uint8Array; readonly path: string }[] = [];
  let chunks: Buffer[] = [];
  let createdDirs = new Set<string>();
  let payloadBytes = 0;

  const flush = () => {
    if (batchFiles.length === 0) return;
    chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2));
    batches.push({ files: batchFiles, payload: Buffer.concat(chunks) });
    batchFiles = [];
    chunks = [];
    createdDirs = new Set<string>();
    payloadBytes = 0;
  };

  for (const file of files) {
    const relativePath = file.path.replace(/^\/+/u, "");
    const addedBytes = file.content.byteLength + TAR_BLOCK_SIZE * 4;
    if (batchFiles.length > 0 && payloadBytes + addedBytes > DOCKER_WRITE_BATCH_MAX_PAYLOAD_BYTES) {
      flush();
    }
    const dir = posixDirname(relativePath);
    if (dir !== "." && dir !== "") {
      const parts = dir.split("/");
      let current = "";
      for (const part of parts) {
        current = current.length === 0 ? part : `${current}/${part}`;
        if (createdDirs.has(current)) continue;
        createdDirs.add(current);
        chunks.push(...encodeTarEntry(`${current}/`, new Uint8Array(0), "5", 0o755));
      }
    }
    chunks.push(...encodeTarEntry(relativePath, file.content, "0", 0o644));
    payloadBytes += addedBytes;
    batchFiles.push(file);
  }

  flush();
  return batches;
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
      for (const batch of buildDockerWriteBatches(options.files)) {
        const result = await cli.run(
          ["exec", "-i", containerIdentity, "tar", "-xf", "-", "-C", "/"],
          {
            signal: options.signal,
            stdin: batch.payload,
          },
        );
        const label =
          batch.files.length === 1
            ? `write "${batch.files[0]!.path}" into sandbox container`
            : `write ${batch.files.length} files into sandbox container (starting at "${batch.files[0]!.path}")`;
        expectDockerSuccess(result, label);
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
