import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  HarnessSettings,
} from "../core/harness.ts";
import { buildBundle, hashInputs } from "./bundle.ts";
import type { NodeRuntimeArch } from "./node-runtime.ts";
import { AGENT_BUDGET_ENV, agentBudgetEnv, agentTimeoutFailure } from "./agent-deadline.ts";
import { WITHHELD_CREDENTIAL_ENV } from "./pi/plan.ts";

const execFileAsync = promisify(execFile);
const HERMES_VERSION = "0.19.0";
const HERMES_RELEASE = "v2026.7.20";
const PYTHON_VERSION = "3.13";
const UV_VERSION = "0.12.12";
/** Upper bound on the upload time of the PyPI packages setup resolves for the wheel. */
const PYPI_EXCLUDE_NEWER = "2026-09-11T00:00:00Z";
/** Hermes' console scripts (the wheel's entry_points.txt), removed so none can be found in the venv. */
const HERMES_CONSOLE_SCRIPTS = ["hermes", "hermes-acp", "hermes-agent"];
/**
 * Starts Hermes' CLI entry point under a name that is not `hermes`. With the console scripts gone
 * and argv[0] renamed, tools/environments/local.py `_resolve_hermes_bin_dir` finds no hermes
 * executable (not on PATH, not argv[0], not next to sys.executable), so it adds no venv directory
 * to the terminal tool's PATH. `-c` also avoids running hermes_cli.main twice, as `-m` would.
 */
const HERMES_LAUNCHER =
  'import sys; sys.argv[0] = "hermes-eve-bench"; from hermes_cli.main import main; sys.exit(main())';
/** Hermes cost_status values that carry a priced amount; "included" and "unknown" do not. */
const HERMES_PRICED_STATUSES: readonly string[] = ["actual", "estimated"];
const ARCHES = ["x64", "arm64"] as const;
const WHEEL_NAME = `hermes_agent-${HERMES_VERSION}-py3-none-any.whl`;
const WHEEL_URL = `https://files.pythonhosted.org/packages/e5/30/c85be8290e9565dc3c7a9720e93f3e59e09b1b163487be4946c3aa848f80/${WHEEL_NAME}`;
const WHEEL_SHA256 = "bd0bac012aee38a60894781f4597dc29ee7bedb3448540249921f10d3bef327f";
const UV_RELEASES: Readonly<
  Record<NodeRuntimeArch, { readonly target: string; readonly sha256: string }>
> = {
  x64: {
    target: "x86_64-unknown-linux-musl",
    sha256: "0b0bbd7144f91d9b694e29c920fca3a060322bd134e8507e5eb92049a3e2edf0",
  },
  arm64: {
    target: "aarch64-unknown-linux-musl",
    sha256: "82e59fff633cbd96fb675f37c7a748c056d909a59ecf476f8ff0e5bee76b9b23",
  },
};

export interface HermesHarnessOptions {
  readonly version?: string;
}

/** Packages Hermes Agent's published wheel with portable uv binaries for Linux. */
export function createHermesHarness(options: HermesHarnessOptions = {}): Harness {
  const version = options.version ?? HERMES_VERSION;
  if (version !== HERMES_VERSION) {
    throw new Error(
      `unsupported Hermes version ${version}; artifact checksums are pinned for ${HERMES_VERSION}`,
    );
  }

  return {
    name: "hermes",
    supportsMcpServers: false,
    prepare: (ctx) => prepare(version, ctx),
    setupCommand: (ctx) => `sh ${ctx.installDir}/setup.sh`,
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx: HarnessRunContext) => ({
      HERMES_INSTRUCTION_PATH: ctx.instructionPath,
      HERMES_LOGS_DIR: ctx.logsDir,
      HERMES_MODEL: mapHermesModel(ctx.model),
      HERMES_TASK_WORKDIR: ctx.taskWorkdir,
      ...agentBudgetEnv(ctx),
    }),
  };
}

export function mapHermesModel(model: string): string {
  if (!/^[^/\s]+\/[^\s]+$/u.test(model)) {
    throw new Error(`Hermes model must use provider/model format: ${model}`);
  }
  // The named custom provider sends the complete gateway id to AI Gateway unchanged.
  return model;
}

async function prepare(version: string, ctx: HarnessPrepareContext): Promise<HarnessBundle> {
  const key = (
    await hashInputs(
      `hermes:${version}`,
      `release:${HERMES_RELEASE}`,
      `python:${PYTHON_VERSION}`,
      `uv:${UV_VERSION}`,
      WHEEL_SHA256,
      JSON.stringify(UV_RELEASES),
      SETUP_SH,
      RUN_SH,
      RESULT_PY,
      SUPERVISE_PY,
      HERMES_CONFIG,
    )
  ).slice(0, 16);
  const provenance = {
    key,
    version,
    release: HERMES_RELEASE,
    pythonVersion: PYTHON_VERSION,
    uvVersion: UV_VERSION,
    pypiExcludeNewer: PYPI_EXCLUDE_NEWER,
    packaging: "official-pypi-wheel",
    wheelSha256: WHEEL_SHA256,
    uvSha256: Object.fromEntries(ARCHES.map((arch) => [arch, UV_RELEASES[arch].sha256])),
    // Setup resolves the wheel's transitive dependencies from PyPI, bounded by upload date, in every trial container.
    setupRequiresNetwork: true,
  };
  const [wheel, arch] = await Promise.all([
    ensureHermesWheel(ctx.cacheDir),
    ensureUvRuntime(ctx.cacheDir),
  ]);
  const dir = await buildBundle(ctx.cacheDir, `hermes-${key}`, async (building) => {
    await copyFile(wheel, join(building, WHEEL_NAME));
    await writeFile(join(building, "setup.sh"), SETUP_SH, { mode: 0o755 });
    await writeFile(join(building, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(building, "result.py"), RESULT_PY);
    await writeFile(join(building, "supervise.py"), SUPERVISE_PY);
    await writeFile(join(building, "config.yaml"), HERMES_CONFIG);
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    // TODO(mcp): merge task MCP servers into the per-run Hermes config.
  });
  return {
    dir,
    arch,
    provenance,
    settings: hermesSettings(version),
  };
}

/** The adapter passes no reasoning option, so Hermes uses its own default and records no level. */
export function hermesSettings(version: string): HarnessSettings {
  return { version, release: HERMES_RELEASE, pythonVersion: PYTHON_VERSION, usageSemantics: 2 };
}

async function ensureHermesWheel(cacheDir: string): Promise<string> {
  const root = join(cacheDir, `hermes-${HERMES_VERSION}`);
  const destination = join(root, WHEEL_NAME);
  if (await verifiedFile(destination, WHEEL_SHA256)) return destination;

  await mkdir(root, { recursive: true });
  const temporary = `${destination}.${randomUUID()}.download`;
  try {
    const response = await fetch(WHEEL_URL);
    if (!response.ok) throw new Error(`Failed to download ${WHEEL_URL}: ${response.status}`);
    await writeFile(temporary, Buffer.from(await response.arrayBuffer()));
    await verifyChecksum(temporary, WHEEL_SHA256, WHEEL_NAME);
    await rename(temporary, destination);
    return destination;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function ensureUvRuntime(cacheDir: string): Promise<Record<NodeRuntimeArch, string>> {
  const root = join(cacheDir, `uv-v${UV_VERSION}`);
  const runtimes = Object.fromEntries(ARCHES.map((arch) => [arch, join(root, arch)])) as Record<
    NodeRuntimeArch,
    string
  >;
  await mkdir(root, { recursive: true });
  await Promise.all(ARCHES.map((arch) => ensureUvBinary(root, arch)));
  return runtimes;
}

async function ensureUvBinary(root: string, arch: NodeRuntimeArch): Promise<void> {
  const destination = join(root, arch);
  if (await exists(join(destination, "uv"))) return;

  const release = UV_RELEASES[arch];
  const filename = `uv-${release.target}.tar.gz`;
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${filename}`;
  const archive = join(root, `${filename}.${randomUUID()}.download`);
  const building = `${destination}.${randomUUID()}.building`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status}`);
    await writeFile(archive, Buffer.from(await response.arrayBuffer()));
    await verifyChecksum(archive, release.sha256, filename);
    await mkdir(building, { recursive: true });
    await execFileAsync("tar", [
      "-xzf",
      archive,
      "--strip-components=1",
      "-C",
      building,
      `uv-${release.target}/uv`,
    ]);
    await chmod(join(building, "uv"), 0o755);
    await rm(destination, { recursive: true, force: true });
    await rename(building, destination);
  } finally {
    await rm(building, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
}

async function verifiedFile(path: string, expected: string): Promise<boolean> {
  if (!(await exists(path))) return false;
  return (await fileSha256(path)) === expected;
}

async function verifyChecksum(path: string, expected: string, name: string): Promise<void> {
  const actual = await fileSha256(path);
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${name}: expected ${expected}, received ${actual}`);
  }
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export const HERMES_CONFIG = `custom_providers:
  - name: gateway
    base_url: https://ai-gateway.vercel.sh/v1
    key_env: OPENAI_API_KEY
    api_mode: chat_completions
model:
  default: openai/gpt-5.4
  provider: custom:gateway
toolsets:
  - hermes-cli
agent:
  max_turns: 90
memory:
  memory_enabled: false
  user_profile_enabled: false
checkpoints:
  enabled: false
terminal:
  backend: local
  timeout: 180
  # The terminal tool snapshots a login shell, whose /etc/profile can replace the image's PATH;
  # this file, sourced after the profile, restores the PATH run.sh started with.
  shell_init_files:
    - \${HERMES_HOME}/terminal-path.sh
`;

// Runs as the harness setup step, so installing Python and the wheel's dependencies stays out of
// the agent's timeout, latency, and egress. Everything lands under the install dir for run.sh.
export const SETUP_SH = `#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
export UV_CACHE_DIR="$dir/uv-cache"
export UV_PYTHON_INSTALL_DIR="$dir/python"
# uv's own CPython build, never whatever Python the task image ships.
export UV_PYTHON_PREFERENCE=only-managed
"$dir/arch/uv" venv --no-project --python ${PYTHON_VERSION} "$dir/venv"
"$dir/arch/uv" pip install --python "$dir/venv/bin/python" --exclude-newer ${PYPI_EXCLUDE_NEWER} "$dir/${WHEEL_NAME}"
rm -f ${HERMES_CONSOLE_SCRIPTS.map((name) => `"$dir/venv/bin/${name}"`).join(" ")}
`;

export const RUN_SH = `#!/bin/sh
set -u
dir=$(cd "$(dirname "$0")" && pwd)
: "\${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
: "\${HERMES_INSTRUCTION_PATH:?}"
: "\${HERMES_LOGS_DIR:?}"
: "\${HERMES_MODEL:?}"
: "\${HERMES_TASK_WORKDIR:?}"
# Hermes reads the key its custom provider names and strips OPENAI_API_KEY from terminal commands;
# it knows nothing of the other forwarded credentials, so they leave its environment.
export OPENAI_API_KEY="$AI_GATEWAY_API_KEY"
unset ${WITHHELD_CREDENTIAL_ENV.filter((name) => name !== "OPENAI_API_KEY").join(" ")}
export OPENAI_BASE_URL="https://ai-gateway.vercel.sh/v1"
export HERMES_HOME="$HERMES_LOGS_DIR/hermes-home"
export TERMINAL_ENV=local
mkdir -p "$HERMES_HOME" "$HERMES_LOGS_DIR"
cp "$dir/config.yaml" "$HERMES_HOME/config.yaml"
"$dir/venv/bin/python" -I -c 'import os, shlex, sys; open(sys.argv[1], "w").write("export PATH=" + shlex.quote(os.environ["PATH"]) + "\\n")' "$HERMES_HOME/terminal-path.sh"
printf '{"status":"failed","exitCode":125}\\n' >"$HERMES_LOGS_DIR/result.json"
# TODO(mcp): append task MCP server entries before invoking Hermes.
set +e
"$dir/venv/bin/python" -I "$dir/supervise.py" "$HERMES_LOGS_DIR/agent-timeout.json" \\
  "$dir/venv/bin/python" -I -c '${HERMES_LAUNCHER}' -z "$(cat "$HERMES_INSTRUCTION_PATH")" \\
  --provider custom:gateway \\
  --model "$HERMES_MODEL" \\
  --toolsets hermes-cli \\
  --usage-file "$HERMES_LOGS_DIR/usage.json" \\
  >"$HERMES_LOGS_DIR/hermes.txt" 2>"$HERMES_LOGS_DIR/hermes.stderr.txt"
code=$?
set -e
cat "$HERMES_LOGS_DIR/hermes.txt" "$HERMES_LOGS_DIR/hermes.stderr.txt"
set +e
"$dir/venv/bin/python" -I "$dir/result.py" \\
  "$HERMES_LOGS_DIR/usage.json" "$HERMES_LOGS_DIR/hermes.txt" "$HERMES_LOGS_DIR/hermes.stderr.txt" \\
  "$HERMES_LOGS_DIR/transcript.json" "$HERMES_LOGS_DIR/result.json" "$HERMES_TASK_WORKDIR/answer.json" "$code" "$HERMES_LOGS_DIR/agent-timeout.json"
result_code=$?
set -e
if [ "$code" -eq 0 ] && [ "$result_code" -ne 0 ]; then
  code=$result_code
fi
exit "$code"
`;

/**
 * `result.py <usage> <stdout> <stderr> <transcript> <result> <answer> <exit-code> [timeout-file]`
 * writes result.json from Hermes' `--usage-file` report. Hermes 0.19.0 (agent/usage_pricing.py)
 * counts input_tokens without cache reads and writes, so they are added back; its output_tokens
 * are the provider's completion tokens, which already include reasoning_tokens.
 */
export const RESULT_PY = `import json
import sys
from pathlib import Path

usage_path, raw_path, stderr_path, transcript_path, result_path, answer_path, exit_code_text = sys.argv[1:8]
timeout_path = sys.argv[8] if len(sys.argv) > 8 else None
exit_code = int(exit_code_text)
try:
    usage = json.loads(Path(usage_path).read_text(encoding="utf-8"))
except Exception:
    usage = None
if not isinstance(usage, dict):
    usage = {}
raw = Path(raw_path).read_text(encoding="utf-8", errors="replace")
stderr = Path(stderr_path).read_text(encoding="utf-8", errors="replace")
Path(transcript_path).write_text(json.dumps({"output": raw, "stderr": stderr}, indent=2) + "\\n", encoding="utf-8")
# Hermes can report a failed model call while exiting zero; the runner must still see failure.
reported_failure = usage.get("failed") is True or usage.get("completed") is False
effective_exit_code = 1 if exit_code == 0 and reported_failure else exit_code
result = {
    "status": "completed" if effective_exit_code == 0 else "failed",
    "exitCode": effective_exit_code,
}


def is_count(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0


counts = [usage.get(key) for key in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")]
if all(is_count(value) for value in counts):
    result["usage"] = {
        "inputTokens": counts[0] + counts[2] + counts[3],
        "outputTokens": counts[1],
        "cachedTokens": counts[2],
    }
    # Without pricing for the route Hermes leaves the estimate at 0 with cost_status "unknown".
    cost = usage.get("estimated_cost_usd")
    if usage.get("cost_status") in ${JSON.stringify(HERMES_PRICED_STATUSES)} and is_count(cost):
        result["usage"]["costUsd"] = cost
# Tokens accrue only from model responses; api_calls counts requests as they start, so it is no evidence.
if any(is_count(value) and value > 0 for value in counts):
    result["reachedModel"] = True
if timeout_path and Path(timeout_path).is_file():
    result["status"] = "failed"
    result["failure"] = json.loads(Path(timeout_path).read_text(encoding="utf-8"))
Path(result_path).write_text(json.dumps(result, indent=2) + "\\n", encoding="utf-8")
# After result.json, so usage and a timeout survive an agent that removed or replaced its workdir.
try:
    # hermes -z prints only the final response to stdout and appends one newline.
    Path(answer_path).write_text(raw[:-1] if raw.endswith("\\n") else raw, encoding="utf-8")
except OSError as error:
    print(f"[eve-bench] could not write {answer_path}: {error}", file=sys.stderr)
raise SystemExit(effective_exit_code)
`;

/**
 * `supervise.py <timeout-file> <command> [args...]` mirrors agent-deadline.ts SUPERVISE_MJS, since
 * the Hermes bundle ships Python but no Node: when the EVE_BENCH_AGENT_BUDGET_MS budget, counted on
 * its own monotonic clock from its start, runs out, it writes the agent.timeout failure to
 * <timeout-file>, kills the command's process tree, and exits 124.
 */
export const SUPERVISE_PY = `import json
import os
import signal
import subprocess
import sys
import time

FAILURE = json.loads(${JSON.stringify(JSON.stringify(agentTimeoutFailure()))})


def process_parents():
    try:
        entries = [entry for entry in os.listdir("/proc") if entry.isdigit()]
    except OSError:
        entries = []
    parents = []
    for entry in entries:
        try:
            with open(f"/proc/{entry}/stat", encoding="utf-8", errors="replace") as file:
                stat = file.read()
            parents.append((int(entry), int(stat[stat.rindex(")") + 2:].split(" ")[1])))
        except (OSError, ValueError):
            pass
    if entries:
        return parents
    # Without /proc, as on macOS, ps lists the same pairs.
    try:
        listing = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return parents
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) == 2 and all(field.isdigit() for field in fields):
            parents.append((int(fields[0]), int(fields[1])))
    return parents


def kill_process_tree(pid):
    # As agent-deadline.ts killProcessTree: stop the CLI, then each descendant as it is found, so
    # none can fork past the walk, then kill the whole tree. No process group is involved.
    def send(target, sig):
        try:
            os.kill(target, sig)
        except OSError:
            pass

    send(pid, signal.SIGSTOP)
    tree = {pid}
    grew = True
    while grew:
        grew = False
        for child, parent in process_parents():
            if parent in tree and child not in tree:
                tree.add(child)
                send(child, signal.SIGSTOP)
                grew = True
    for target in tree:
        send(target, signal.SIGKILL)


timeout_path, *command = sys.argv[1:]
try:
    budget = float(os.environ.get(${JSON.stringify(AGENT_BUDGET_ENV)}) or -1)
except ValueError:
    budget = -1
deadline = time.monotonic() + budget / 1000 if budget >= 0 else None
if os.path.exists(timeout_path):
    os.remove(timeout_path)
# No session of its own: the trial's hard kill of the agent step's process group must reach Hermes.
try:
    child = subprocess.Popen(command)
except OSError as error:
    print(error, file=sys.stderr)
    raise SystemExit(127)
try:
    code = child.wait(timeout=None if deadline is None else max(0.0, deadline - time.monotonic()))
except subprocess.TimeoutExpired:
    with open(timeout_path, "w", encoding="utf-8") as file:
        json.dump(FAILURE, file)
    kill_process_tree(child.pid)
    child.wait()
    # Reported as a timeout even if Hermes exited 0 just as it was being stopped.
    raise SystemExit(124)
raise SystemExit(code if code >= 0 else 128 - code)
`;
