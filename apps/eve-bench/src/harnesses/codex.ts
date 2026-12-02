import { execFile } from "node:child_process";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  ReasoningLevel,
} from "../core/harness.ts";
import { REASONING_LEVELS } from "../core/harness.ts";
import type { McpServer } from "../core/task.ts";
import { buildBundle, hashInputs } from "./bundle.ts";
import { ensureNodeRuntime, type NodeRuntimeArch } from "./node-runtime.ts";
import {
  AGENT_BUDGET_ENV,
  agentBudgetEnv,
  agentDeadline,
  agentTimeoutFailure,
  killProcessTree,
  msUntilDeadline,
  processParents,
  supervisedExitCode,
} from "./agent-deadline.ts";
import { GATEWAY_BASE_URL, WITHHELD_CREDENTIAL_ENV } from "./pi/plan.ts";

const execFileAsync = promisify(execFile);
const ARCHES = ["x64", "arm64"] as const;
const CODEX_VERSION = "0.154.0";
const NODE_VERSION = "24.19.0";
// The fixed cutoff makes the install reproducible and also permits a release that
// is newer than npm's package-age guard at the time this harness was authored.
const NPM_BEFORE = "2026-09-11T00:00:00Z";

export interface CodexHarnessOptions {
  readonly version?: string;
  readonly nodeVersion?: string;
  /** Written as `model_reasoning_effort`. */
  readonly reasoning: ReasoningLevel;
}

export interface CodexUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly costUsd?: number;
}

export interface CodexResult {
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly usage?: CodexUsage;
  /** Present when an event shows Codex received a model response, even without usage. */
  readonly reachedModel?: true;
  readonly failure?: { readonly type: string; readonly message: string };
}

/** Installs pinned Codex CLI builds for both Linux architectures. */
export function createCodexHarness(options: CodexHarnessOptions): Harness {
  const version = options.version ?? CODEX_VERSION;
  const nodeVersion = options.nodeVersion ?? NODE_VERSION;
  return {
    name: "codex",
    prepare: (ctx) => prepare(version, nodeVersion, options.reasoning, ctx),
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx: HarnessRunContext) => ({
      CODEX_INSTRUCTION_PATH: ctx.instructionPath,
      CODEX_LOGS_DIR: ctx.logsDir,
      CODEX_MODEL: mapCodexModel(ctx.model),
      CODEX_MCP_SERVERS: JSON.stringify(ctx.mcpServers),
      CODEX_REASONING_EFFORT: options.reasoning,
      CODEX_TASK_WORKDIR: ctx.taskWorkdir,
      ...agentBudgetEnv(ctx),
    }),
  };
}

/** AI Gateway model identifiers are accepted by Codex without rewriting. */
export function mapCodexModel(model: string): string {
  return model;
}

/**
 * Uses pi/plan.ts's custom Gateway provider without changing Codex's Responses protocol. Shell
 * tools run non-login shells (a login profile could replace the image's PATH) and without the
 * forwarded credentials, which Codex reads from its own environment.
 */
export function renderCodexConfig(mcpServers: readonly McpServer[], reasoning?: string): string {
  const servers = validateCodexMcpServers(mcpServers);
  let config =
    `model_provider = "eve-bench-gateway"\nopenai_base_url = ${JSON.stringify(GATEWAY_BASE_URL)}\n` +
    (reasoning ? `model_reasoning_effort = ${JSON.stringify(reasoning)}\n` : "") +
    "allow_login_shell = false\n" +
    `\n[shell_environment_policy]\nexclude = ${JSON.stringify(WITHHELD_CREDENTIAL_ENV)}\n` +
    '\n[model_providers.eve-bench-gateway]\nname = "eve-bench-gateway"\n' +
    `base_url = ${JSON.stringify(GATEWAY_BASE_URL)}\nwire_api = "responses"\n` +
    'env_key = "AI_GATEWAY_API_KEY"\nrequires_openai_auth = false\n';
  for (const server of servers) {
    config += `\n[mcp_servers.${server.name}]\nurl = ${JSON.stringify(server.url)}\n`;
  }
  return config;
}

function validateCodexMcpServers(mcpServers: readonly McpServer[]): readonly McpServer[] {
  const names = new Set<string>();
  return mcpServers.filter((server) => {
    if (server.transport !== "streamable-http") return false;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(server.name)) {
      throw new Error(
        "Codex MCP server names must contain only letters, numbers, underscores, or hyphens",
      );
    }
    if (names.has(server.name)) {
      throw new Error(`Codex MCP server name is duplicated: ${server.name}`);
    }
    names.add(server.name);
    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      throw new Error(`Codex MCP server URL is invalid: ${server.name}`);
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error(
        `Codex MCP server URL must be an HTTP(S) URL without credentials or a fragment: ${server.name}`,
      );
    }
    return true;
  });
}

/** Derives runner telemetry from Codex's JSONL stream. */
export function deriveCodexResult(events: string, exitCode: number): CodexResult {
  const usage = findUsage(events);
  const failure = findFailure(events);
  const reached =
    (usage !== undefined && usage.inputTokens + usage.outputTokens > 0) ||
    codexReachedModel(events);
  const result: { -readonly [K in keyof CodexResult]: CodexResult[K] } = {
    status: exitCode === 0 && !failure ? "completed" : "failed",
    exitCode,
  };
  if (usage) result.usage = usage;
  if (reached) result.reachedModel = true;
  if (failure) result.failure = failure;
  return result;
}

/**
 * Whether `codex exec --json` shows a model response. Every thread item except `error` (agent
 * messages, reasoning, commands, file changes, tool calls, searches, plans) comes from model
 * output, so a stream cut off mid-turn, where `turn.completed` never arrives, still counts.
 */
function codexReachedModel(events: string): boolean {
  for (const line of events.split(/\r?\n/)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const record = object(event);
    const item = object(record?.item);
    if (
      typeof record?.type === "string" &&
      record.type.startsWith("item.") &&
      item &&
      item.type !== "error"
    )
      return true;
  }
  return false;
}

function findFailure(events: string): CodexResult["failure"] {
  let failure: CodexResult["failure"];
  for (const line of events.split(/\r?\n/)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const record = object(event);
    if (!record) continue;
    // A completed turn supersedes transient errors emitted during retries.
    if (record.type === "turn.completed") failure = undefined;
    const payload = record.type === "event_msg" ? object(record.payload) : record;
    if (payload?.type !== "error" && payload?.type !== "turn.failed") continue;
    const error = object(payload.error) ?? payload;
    const type = error.type ?? error.name ?? payload.type;
    if (
      typeof type === "string" &&
      type.trim() &&
      typeof error.message === "string" &&
      error.message.trim()
    ) {
      failure = { type, message: error.message };
    }
  }
  return failure;
}

function findUsage(events: string): CodexUsage | undefined {
  const lines = events.trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    let event: unknown;
    try {
      event = JSON.parse(lines[index] ?? "");
    } catch {
      continue;
    }
    const record = object(event);
    if (!record) continue;

    const direct = object(record.usage);
    if (record.type === "turn.completed" && direct) {
      const usage = normalizeUsage(direct);
      if (usage) return usage;
    }

    const payload = object(record.payload);
    const info = payload?.type === "token_count" ? object(payload.info) : undefined;
    const total = object(info?.total_token_usage);
    if (record.type === "event_msg" && total) {
      const usage = normalizeUsage(total, info);
      if (usage) return usage;
    }
  }
  return undefined;
}

function normalizeUsage(
  usage: Record<string, unknown>,
  info?: Record<string, unknown>,
): CodexUsage | undefined {
  const inputTokens = number(usage.input_tokens ?? usage.inputTokens);
  const outputTokens = number(usage.output_tokens ?? usage.outputTokens);
  const cachedTokens = number(usage.cached_input_tokens ?? usage.cachedTokens) ?? 0;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const costUsd = number(usage.cost_usd ?? usage.costUsd ?? info?.total_cost ?? info?.cost_usd);
  const normalized: { -readonly [K in keyof CodexUsage]: CodexUsage[K] } = {
    inputTokens,
    outputTokens,
    cachedTokens,
  };
  if (costUsd !== undefined) normalized.costUsd = costUsd;
  return normalized;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function prepare(
  version: string,
  nodeVersion: string,
  reasoning: CodexHarnessOptions["reasoning"],
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const runner = runnerSource();
  const key = (
    await hashInputs("codex", version, nodeVersion, `reasoning:${reasoning}`, RUN_SH, runner)
  ).slice(0, 16);
  const provenance = { key, codex: version, node: nodeVersion, reasoningEffort: reasoning };
  const runtime = await ensureNodeRuntime(ctx.cacheDir, nodeVersion);
  const dir = await buildBundle(ctx.cacheDir, `codex-${key}`, async (building) => {
    await writeFile(join(building, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(building, "runner.mjs"), runner);
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  const archEntries = await Promise.all(
    ARCHES.map(
      async (arch) => [arch, await prepareArch(ctx.cacheDir, key, version, arch, runtime)] as const,
    ),
  );
  return {
    dir,
    arch: Object.fromEntries(archEntries) as Record<NodeRuntimeArch, string>,
    provenance,
    settings: { version, reasoning, nodeVersion, usageSemantics: 2 },
  };
}

async function prepareArch(
  cacheDir: string,
  key: string,
  version: string,
  arch: NodeRuntimeArch,
  runtime: Readonly<Record<NodeRuntimeArch, string>>,
): Promise<string> {
  return buildBundle(cacheDir, `codex-${key}-${arch}`, async (building) => {
    const app = join(building, "app");
    await mkdir(app, { recursive: true });
    await execFileAsync(
      "npm",
      [
        "install",
        "--prefix",
        app,
        `@openai/codex@${version}`,
        "--os=linux",
        `--cpu=${arch}`,
        `--before=${NPM_BEFORE}`,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--registry=https://registry.npmjs.org",
        "--userconfig=/dev/null",
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    await cp(join(runtime[arch], "node"), join(building, "node"));
    // buildBundle uses run.sh as its completion marker; only the top-level copy executes.
    await writeFile(join(building, "run.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  });
}

function runnerSource(): string {
  return `import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { constants } from "node:os";
import { join } from "node:path";

const GATEWAY_BASE_URL = ${JSON.stringify(GATEWAY_BASE_URL)};
const WITHHELD_CREDENTIAL_ENV = ${JSON.stringify(WITHHELD_CREDENTIAL_ENV)};
${renderCodexConfig.toString()}
${validateCodexMcpServers.toString()}
${deriveCodexResult.toString()}
${codexReachedModel.toString()}
${findFailure.toString()}
${findUsage.toString()}
${normalizeUsage.toString()}
${object.toString()}
${number.toString()}
${agentTimeoutFailure.toString()}
${agentDeadline.toString()}
${msUntilDeadline.toString()}
${supervisedExitCode.toString()}
${killProcessTree.toString()}
${processParents.toString()}

// The budget counts from the runner's start on its own clock, like supervise.mjs.
const deadline = agentDeadline(process.env[${JSON.stringify(AGENT_BUDGET_ENV)}]);
const codexHome = process.env.CODEX_HOME;
const installDir = process.env.CODEX_INSTALL_DIR;
const instructionPath = process.env.CODEX_INSTRUCTION_PATH;
const logsDir = process.env.CODEX_LOGS_DIR;
const model = process.env.CODEX_MODEL;
const mcpServers = process.env.CODEX_MCP_SERVERS;
const gatewayApiKey = process.env.AI_GATEWAY_API_KEY;
const taskWorkdir = process.env.CODEX_TASK_WORKDIR;
const reasoning = process.env.CODEX_REASONING_EFFORT || undefined;
if (reasoning !== undefined && !${JSON.stringify(REASONING_LEVELS)}.includes(reasoning)) throw new Error("Unsupported Codex reasoning value");
if (!codexHome || !installDir || !instructionPath || !logsDir || !model || !mcpServers || !gatewayApiKey || !taskWorkdir) {
  throw new Error("Codex runner environment is incomplete");
}
let parsedMcpServers;
try {
  parsedMcpServers = JSON.parse(mcpServers);
} catch {
  throw new Error("Codex MCP server configuration is invalid JSON");
}
if (!Array.isArray(parsedMcpServers)) throw new Error("Codex MCP server configuration must be an array");
await writeFile(join(codexHome, "config.toml"), renderCodexConfig(parsedMcpServers, reasoning));

const eventsPath = join(logsDir, "events.ndjson");
const lastMessagePath = join(logsDir, "last-message.md");
const events = createWriteStream(eventsPath);
await rm(lastMessagePath, { force: true });
const remainingMs = msUntilDeadline(deadline);
let timedOut = false;
// No process group of its own: the trial's hard kill of the agent step's group must reach Codex.
const child = spawn(process.execPath, [
  join(installDir, "arch/app/node_modules/@openai/codex/bin/codex.js"),
  "exec",
  "--dangerously-bypass-approvals-and-sandbox",
  "--skip-git-repo-check",
  "--json",
  "--model", model,
  "-C", taskWorkdir,
  "--output-last-message", lastMessagePath,
  await readFile(instructionPath, "utf8"),
], { stdio: ["ignore", "pipe", "pipe"] });
const timer = remainingMs === undefined
  ? undefined
  : setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
    }, remainingMs);
child.stdout.pipe(events, { end: false });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
const [exitCode, signal] = await new Promise((resolve) => {
  child.on("error", (error) => {
    console.error(error);
    resolve([1, null]);
  });
  child.on("close", (code, signal) => resolve([code, signal]));
});
clearTimeout(timer);
events.end();
await finished(events);
const reportedExitCode = supervisedExitCode(timedOut, exitCode, constants.signals[signal]);
const derived = deriveCodexResult(await readFile(eventsPath, "utf8"), reportedExitCode);
const result = timedOut ? { ...derived, status: "failed", failure: agentTimeoutFailure() } : derived;
await writeFile(join(logsDir, "result.json"), JSON.stringify(result, null, 2) + "\\n");
process.exitCode = reportedExitCode;
// After result.json, so usage and a timeout survive an agent that removed or replaced its workdir.
// Answer-graded tasks score an empty answer 0 rather than failing to read a missing file.
await writeFile(join(taskWorkdir, "answer.json"), await readFile(lastMessagePath, "utf8").catch(() => ""))
  .catch((error) => console.error("[eve-bench] could not write answer.json: " + error.message));
`;
}

const RUN_SH = `#!/bin/sh
set -eu
: "\${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
export OPENAI_BASE_URL="${GATEWAY_BASE_URL}"
export CODEX_HOME="/tmp/eve-bench-codex-home"
export CODEX_INSTALL_DIR=$(cd "$(dirname "$0")" && pwd)
rm -rf "$CODEX_HOME"
mkdir -p "$CODEX_HOME"
exec "$CODEX_INSTALL_DIR/arch/node" "$CODEX_INSTALL_DIR/runner.mjs"
`;
