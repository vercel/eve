import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  HarnessSettings,
  ReasoningLevel,
} from "../core/harness.ts";
import { REASONING_LEVELS } from "../core/harness.ts";
import type { McpServer } from "../core/task.ts";
import { buildBundle, hashInputs } from "./bundle.ts";
import { ensureNodeRuntime, type NodeRuntimeArch } from "./node-runtime.ts";
import { agentBudgetEnv, SUPERVISE_MJS, withAgentTimeout } from "./agent-deadline.ts";

const execFileAsync = promisify(execFile);
const FX_VERSION = "0.0.18";
const NODE_VERSION = "24.19.0";
const ARCHES = ["x64", "arm64"] as const;
/** fx's statically linked Linux release archives, pinned to the checksums releases.fx.sh publishes. */
const FX_RELEASES: Readonly<
  Record<NodeRuntimeArch, { readonly target: string; readonly sha256: string }>
> = {
  x64: {
    target: "linux-x86_64",
    sha256: "e4912040c1fb2a1cda4162fd8f40fc66aa80a1a0a306af6332b5426bdcac99b6",
  },
  arm64: {
    target: "linux-aarch64",
    sha256: "432a343b7d0fb15dce454ab1e100401df1ee4f01fb1e689a64557e6b9a57ece5",
  },
};

export interface FxHarnessOptions {
  readonly version?: string;
  /** Passed to `fx ask --effort`. */
  readonly reasoning: ReasoningLevel;
}

export interface FxResult {
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens: number;
  };
  /** Present when the report shows a model response, even without usage. */
  readonly reachedModel?: true;
  readonly failure?: { readonly type: string; readonly message: string };
  /** Tool calls only: the report's `steps` counts tool calls, not model steps, and it has no per-step usage. */
  readonly overhead?: { readonly toolCalls: Record<string, number> };
}

/** Packages the pinned fx release binary with a Linux Node runtime (for the supervisor) per architecture. */
export function createFxHarness(options: FxHarnessOptions): Harness {
  const version = options.version ?? FX_VERSION;
  if (version !== FX_VERSION) {
    throw new Error(
      `unsupported fx version ${version}; artifact checksums are pinned for ${FX_VERSION}`,
    );
  }
  if (!REASONING_LEVELS.includes(options.reasoning))
    throw new Error(`unsupported fx reasoning level ${options.reasoning}`);
  return {
    name: "fx",
    prepare: (ctx) => prepare(version, options.reasoning, ctx),
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx: HarnessRunContext) => {
      const env: Record<string, string> = {
        // Not FX_*: fx reads that namespace (FX_MODEL, FX_PROVIDER, ...) itself.
        EVE_BENCH_FX_INSTRUCTION_PATH: ctx.instructionPath,
        EVE_BENCH_FX_LOGS_DIR: ctx.logsDir,
        EVE_BENCH_FX_MODEL: mapFxModel(ctx.model),
        EVE_BENCH_FX_REASONING: options.reasoning,
        EVE_BENCH_FX_TASK_WORKDIR: ctx.taskWorkdir,
        ...agentBudgetEnv(ctx),
      };
      if (ctx.mcpServers.length > 0) {
        env.EVE_BENCH_FX_MCP_SERVERS = JSON.stringify(ctx.mcpServers);
      }
      return env;
    },
  };
}

/**
 * The task's MCP servers as fx's profile `mcp.json`, with each server in `relayed` at its relay's
 * URL. fx-mcp.mjs writes this into the run's harness-owned `$FX_HOME`, which `fx ask` reads in
 * place of `~/.fx` without an approval step.
 */
export function renderFxMcpConfig(
  mcpServers: readonly McpServer[],
  relayed: Readonly<Record<string, string>> = {},
): string {
  const servers: Record<string, { type: "http"; url: string }> = {};
  for (const server of mcpServers) {
    if (server.transport !== "streamable-http")
      throw new Error(`fx only supports streamable-http MCP servers: ${server.name}`);
    // fx's own rule for server names, which keeps its tool names `mcp_<server>_<tool>`.
    if (!/^[A-Za-z0-9_-]+$/u.test(server.name) || server.name in servers) {
      throw new Error(`Invalid or duplicate fx MCP server name: ${server.name}`);
    }
    if (!URL.canParse(server.url) || !["http:", "https:"].includes(new URL(server.url).protocol)) {
      throw new Error(`fx MCP server URL must use HTTP(S): ${server.url}`);
    }
    servers[server.name] = { type: "http", url: relayed[server.name] ?? server.url };
  }
  return `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
}

/**
 * `node fx-mcp.mjs <config-path> <command> [args...]` runs the command with the task's MCP servers
 * (EVE_BENCH_FX_MCP_SERVERS) in fx's `mcp.json` at <config-path>, and removes that file when the
 * command exits. fx 0.0.18 refuses plain HTTP except to a loopback address with a port, and task
 * servers are plain HTTP on the task's network (`http://d0-fixture:8000/mcp`), so each one is
 * reached through a relay on 127.0.0.1 that forwards every request unchanged, its Host header
 * included.
 */
export const FX_MCP_MJS = `import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { constants } from "node:os";
import { dirname } from "node:path";

${renderFxMcpConfig.toString()}

const [configPath, command, ...args] = process.argv.slice(2);
if (!configPath || !command) throw new Error("usage: fx-mcp.mjs <config-path> <command> [args...]");
const servers = JSON.parse(process.env.EVE_BENCH_FX_MCP_SERVERS ?? "[]");
const relayed = {};
for (const server of servers) {
  const upstream = new URL(server.url);
  if (upstream.protocol !== "http:") continue;
  const relay = createServer((incoming, outgoing) => {
    const forward = request(
      { host: upstream.hostname, port: upstream.port || 80, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: upstream.host } },
      (reply) => {
        outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(outgoing);
      },
    );
    forward.on("error", () => (outgoing.headersSent ? outgoing.destroy() : outgoing.writeHead(502).end()));
    outgoing.on("close", () => forward.destroy());
    incoming.pipe(forward);
  });
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayed[server.name] = \`http://127.0.0.1:\${relay.address().port}\${upstream.pathname}\${upstream.search}\`;
}
try {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  await writeFile(configPath, renderFxMcpConfig(servers, relayed), { mode: 0o600, flag: "wx" });
} catch {
  console.error(\`[eve-bench] fx config \${configPath} could not be created.\`);
  process.exit(1);
}
const child = spawn(command, args, { stdio: "inherit" });
const code = await new Promise((resolve) => {
  child.on("error", (error) => (console.error(error.message), resolve(127)));
  child.on("close", (status, signal) => resolve(status ?? 128 + (constants.signals[signal] ?? 0)));
});
await rm(configPath, { force: true });
process.exit(code);
`;

export function mapFxModel(model: string): string {
  if (!/^[^/\s]+\/[^\s]+$/u.test(model))
    throw new Error(`fx model must use provider/model format: ${model}`);
  // fx's built-in gateway provider sends AI Gateway ids unchanged.
  return model;
}

/**
 * Derives result.json from `fx ask --json`, which prints one report when it exits. Its usage sums
 * the main agent's completions: input already includes cache reads and writes, and output includes
 * reasoning. A run stopped at its deadline prints no report, so its usage is unknown.
 */
export function deriveFxResult(output: string, stderr: string, exitCode: number): FxResult {
  const report = fxReport(output);
  const failed = exitCode !== 0 || report?.exit_code !== 0;
  const usage = record(report?.usage);
  const inputTokens = count(usage?.input_tokens);
  const outputTokens = count(usage?.output_tokens);
  const toolCalls = report?.tool_calls;
  // Each call the main agent started, by the name the model called; task MCP tools are `mcp_<server>_<tool>`.
  const calledTools = Array.isArray(toolCalls)
    ? toolCalls.map((call) => record(call)?.name)
    : undefined;
  const overheadToolCalls: Record<string, number> = {};
  for (const name of calledTools ?? []) {
    if (typeof name === "string" && name)
      overheadToolCalls[name] = (overheadToolCalls[name] ?? 0) + 1;
  }
  const reached =
    (inputTokens ?? 0) + (outputTokens ?? 0) > 0 ||
    (Array.isArray(toolCalls) && toolCalls.length > 0) ||
    (typeof report?.final_output === "string" && report.final_output.length > 0);
  // fx writes the reason a run ended to stderr as `fx ask: <reason>`, after any warnings.
  const reason = failed
    ? stderr
        .split(/\r?\n/)
        .findLast((line) => line.startsWith("fx ask: "))
        ?.slice("fx ask: ".length)
        .trim()
    : undefined;
  const result: { -readonly [K in keyof FxResult]: FxResult[K] } = {
    status: failed ? "failed" : "completed",
    exitCode,
  };
  if (inputTokens !== undefined && outputTokens !== undefined) {
    result.usage = {
      inputTokens,
      outputTokens,
      cachedTokens: count(usage?.cache_read_tokens) ?? 0,
    };
  }
  if (reached) result.reachedModel = true;
  if (reason) result.failure = { type: "fx.error", message: reason };
  if (calledTools) result.overhead = { toolCalls: overheadToolCalls };
  return result;
}

/** The final assistant response, or undefined when none completed. */
export function findFxAnswer(output: string): string | undefined {
  const answer = fxReport(output)?.final_output;
  return typeof answer === "string" ? answer : undefined;
}

/** The `--json` report: the whole output, or its last JSON object line when something else was printed too. */
function fxReport(output: string): Record<string, unknown> | undefined {
  for (const text of [output, ...output.split(/\r?\n/).reverse()]) {
    try {
      const value = record(JSON.parse(text));
      if (value) return value;
    } catch {
      /* Not JSON. */
    }
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function prepare(
  version: string,
  reasoning: ReasoningLevel,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  // Fails the job before any trial on a server fx cannot configure.
  renderFxMcpConfig(ctx.mcpServers);
  const key = (
    await hashInputs(
      "fx",
      version,
      NODE_VERSION,
      JSON.stringify(FX_RELEASES),
      RUN_SH,
      RESULT_WRITER,
      SUPERVISE_MJS,
      FX_MCP_MJS,
    )
  ).slice(0, 16);
  const provenance = {
    key,
    version,
    nodeVersion: NODE_VERSION,
    reasoningEffort: reasoning,
    taskMcpServers: "$FX_HOME/mcp.json, plain HTTP through a 127.0.0.1 relay",
    sha256: Object.fromEntries(ARCHES.map((arch) => [arch, FX_RELEASES[arch].sha256])),
  };
  const node = await ensureNodeRuntime(ctx.cacheDir, NODE_VERSION);
  const dir = await buildBundle(ctx.cacheDir, `fx-${key}`, async (building) => {
    await writeFile(join(building, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(building, "write-result.mjs"), RESULT_WRITER);
    await writeFile(join(building, "supervise.mjs"), SUPERVISE_MJS);
    await writeFile(join(building, "fx-mcp.mjs"), FX_MCP_MJS);
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  const archEntries = await Promise.all(
    ARCHES.map(
      async (arch) =>
        [arch, await prepareArch(ctx.cacheDir, key, version, arch, node[arch])] as const,
    ),
  );
  return {
    dir,
    arch: Object.fromEntries(archEntries) as Record<NodeRuntimeArch, string>,
    provenance,
    settings: fxSettings(version, reasoning),
  };
}

/**
 * fx 0.0.18 has no setting that removes its web_fetch and exa_search tools in `fx ask` (agent
 * profiles are interactive-only, and `--full-access` bypasses permission rules), so they stay on
 * and are recorded, keeping these baselines apart from runs without web tools.
 */
export function fxSettings(version: string, reasoning: ReasoningLevel): HarnessSettings {
  return { version, reasoning, nodeVersion: NODE_VERSION, usageSemantics: 2, webAccess: true };
}

async function prepareArch(
  cacheDir: string,
  key: string,
  version: string,
  arch: NodeRuntimeArch,
  nodeDir: string,
): Promise<string> {
  return buildBundle(cacheDir, `fx-${key}-linux-${arch}`, async (building) => {
    const { target, sha256 } = FX_RELEASES[arch];
    const url = `https://releases.fx.sh/v${version}/fx-${target}.tar.gz`;
    const archive = join(building, `fx-${target}.${randomUUID()}.tar.gz`);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status}`);
      await writeFile(archive, Buffer.from(await response.arrayBuffer()));
      const actual = await fileSha256(archive);
      if (actual !== sha256)
        throw new Error(`Checksum mismatch for ${url}: expected ${sha256}, received ${actual}`);
      await execFileAsync("tar", ["-xzf", archive, "-C", building, "fx"]);
    } finally {
      await rm(archive, { force: true });
    }
    await chmod(join(building, "fx"), 0o755);
    await cp(join(nodeDir, "node"), join(building, "node"));
  });
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// The instruction reaches fx on stdin, verbatim and once. `--no-save` keeps the run to the main
// agent: no session title request and no subagent tool, whose usage `--json` would not count.
export const RUN_SH = `#!/bin/sh
set -u
dir=$(cd "$(dirname "$0")" && pwd)
: "\${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
: "\${EVE_BENCH_FX_INSTRUCTION_PATH:?}"
: "\${EVE_BENCH_FX_LOGS_DIR:?}"
: "\${EVE_BENCH_FX_MODEL:?}"
: "\${EVE_BENCH_FX_REASONING:?}"
: "\${EVE_BENCH_FX_TASK_WORKDIR:?}"
# fx prefers VERCEL_OIDC_TOKEN to AI_GATEWAY_API_KEY and reads neither provider key.
unset VERCEL_OIDC_TOKEN OPENAI_API_KEY ANTHROPIC_API_KEY
export FX_PROVIDER=gateway
export FX_AUTO_UPGRADE=0
export FX_HOME="$EVE_BENCH_FX_LOGS_DIR/fx-home"
mkdir -p -m 700 "$FX_HOME"
# A task with MCP servers runs fx inside fx-mcp.mjs, which gives fx those servers for the run.
set --
if [ -n "\${EVE_BENCH_FX_MCP_SERVERS:-}" ]; then
  set -- "$dir/arch/node" "$dir/fx-mcp.mjs" "$FX_HOME/mcp.json"
fi
report="$EVE_BENCH_FX_LOGS_DIR/fx.json"
diagnostics="$EVE_BENCH_FX_LOGS_DIR/fx.stderr.txt"
"$@" "$dir/arch/node" "$dir/supervise.mjs" "$EVE_BENCH_FX_LOGS_DIR/agent-timeout.json" \\
  "$dir/arch/fx" ask --json --no-save --full-access \\
  --model "$EVE_BENCH_FX_MODEL" --effort "$EVE_BENCH_FX_REASONING" \\
  < "$EVE_BENCH_FX_INSTRUCTION_PATH" > "$report" 2> "$diagnostics"
exit_code=$?
cat "$report" "$diagnostics"
"$dir/arch/node" "$dir/write-result.mjs" "$report" "$diagnostics" "$EVE_BENCH_FX_LOGS_DIR/result.json" \\
  "$EVE_BENCH_FX_TASK_WORKDIR/answer.json" "$exit_code" "$EVE_BENCH_FX_LOGS_DIR/agent-timeout.json"
exit "$exit_code"
`;

export const RESULT_WRITER = `import { readFile, writeFile } from "node:fs/promises";

${deriveFxResult.toString()}
${findFxAnswer.toString()}
${fxReport.toString()}
${record.toString()}
${count.toString()}
${withAgentTimeout.toString()}

const [reportPath, stderrPath, resultPath, answerPath, exitCodeText, timeoutPath] = process.argv.slice(2);
const output = await readFile(reportPath, "utf8").catch(() => "");
const stderr = await readFile(stderrPath, "utf8").catch(() => "");
const result = await withAgentTimeout(deriveFxResult(output, stderr, Number(exitCodeText)), timeoutPath);
await writeFile(resultPath, JSON.stringify(result, null, 2) + "\\n");
// After result.json, so usage and a timeout survive an agent that removed or replaced its workdir.
await writeFile(answerPath, findFxAnswer(output) ?? "")
  .catch((error) => console.error("[eve-bench] could not write answer.json: " + error.message));
`;
