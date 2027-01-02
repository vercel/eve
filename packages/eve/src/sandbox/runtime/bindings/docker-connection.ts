import { randomUUID } from "node:crypto";
import { dirname as posixDirname } from "node:path/posix";

import type { DockerCli, DockerProcess } from "#sandbox/runtime/bindings/docker-cli.js";
import { stopDockerContainerIfRunning } from "#sandbox/runtime/bindings/docker-container.js";
import { setDockerNetworkPolicy } from "#sandbox/runtime/bindings/docker-network.js";
import { expectDockerSuccess } from "#sandbox/runtime/bindings/docker-utils.js";
import { withConnectionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { shellQuote } from "#shared/shell-quote.js";
import { streamToBuffer } from "#sandbox/runtime/stream-utils.js";
import type {
  DockerSandboxNetworkPolicy,
  DockerSandboxSession,
} from "#sandbox/contracts/docker-sandbox.js";
import type { SandboxConnection } from "#sandbox/contracts/provider.js";

export type DockerSandboxExtensions = Pick<DockerSandboxSession, "setNetworkPolicy"> & {
  readonly getNetworkPolicy?: () => DockerSandboxNetworkPolicy | undefined;
};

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
  readonly initialNetworkPolicy?: DockerSandboxNetworkPolicy;
}): SandboxConnection<DockerSandboxExtensions> {
  const { cli, containerIdentity } = input;
  let currentNetworkPolicy = input.initialNetworkPolicy;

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
      getNetworkPolicy: () => currentNetworkPolicy,
      setNetworkPolicy: async (policy) => {
        await setDockerNetworkPolicy(cli, containerIdentity, policy);
        currentNetworkPolicy = policy;
      },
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
      const wrapped =
        `echo "$$" > ${shellQuote(pidFilePath)}; ` +
        `bash -lc ${shellQuote(options.command)}; ` +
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
      for (const file of options.files) {
        const result = await cli.run(
          [
            "exec",
            "-i",
            containerIdentity,
            "sh",
            "-c",
            `mkdir -p ${shellQuote(posixDirname(file.path))} && cat > ${shellQuote(file.path)}`,
          ],
          { signal: options.signal, stdin: file.content },
        );
        expectDockerSuccess(result, `write "${file.path}" into sandbox container`);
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
