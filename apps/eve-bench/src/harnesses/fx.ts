import { chmod } from "node:fs/promises";
import { join } from "node:path";

import type { Harness, HarnessSettings, ReasoningLevel } from "../core/harness.ts";
import { REASONING_LEVELS } from "../core/harness.ts";
import type { McpServer } from "../core/task.ts";
import { extractVerified, NODE_VERSION, nodeArchBundles } from "./bundle.ts";
import { assertPinned, gatewayModel, prepareScriptBundle, script, scriptHarness } from "./cli.ts";
import { SUPERVISE_MJS, withAgentTimeout } from "./runtime.ts";

const FX_VERSION = "0.0.18";
/** fx's statically linked Linux release archives, pinned to the checksums releases.fx.sh publishes. */
const FX_RELEASES = {
  x64: {
    target: "linux-x86_64",
    sha256: "e4912040c1fb2a1cda4162fd8f40fc66aa80a1a0a306af6332b5426bdcac99b6",
  },
  arm64: {
    target: "linux-aarch64",
    sha256: "432a343b7d0fb15dce454ab1e100401df1ee4f01fb1e689a64557e6b9a57ece5",
  },
} as const;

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

/**
 * Packages the pinned fx release binary with a Linux Node runtime (for the supervisor) per
 * architecture. Its env uses EVE_BENCH_FX_*, since fx reads the FX_* namespace itself.
 */
export function createFxHarness(options: FxHarnessOptions): Harness {
  const version = options.version ?? FX_VERSION;
  const { reasoning } = options;
  assertPinned("fx", version, FX_VERSION);
  if (!REASONING_LEVELS.includes(reasoning))
    throw new Error(`unsupported fx reasoning level ${reasoning}`);
  return scriptHarness({
    name: "fx",
    envPrefix: "EVE_BENCH_FX",
    model: mapFxModel,
    env: (ctx) => ({
      EVE_BENCH_FX_REASONING: reasoning,
      EVE_BENCH_FX_MCP_SERVERS:
        ctx.mcpServers.length > 0 ? JSON.stringify(ctx.mcpServers) : undefined,
    }),
    prepare: (ctx) => {
      renderFxMcpConfig(ctx.mcpServers);
      return prepareScriptBundle(ctx, {
        name: "fx",
        identity: ["fx", version, NODE_VERSION, JSON.stringify(FX_RELEASES)],
        files: {
          "run.sh": RUN_SH,
          "write-result.mjs": RESULT_WRITER,
          "supervise.mjs": SUPERVISE_MJS,
          "fx-mcp.mjs": FX_MCP_MJS,
        },
        provenance: {
          version,
          nodeVersion: NODE_VERSION,
          reasoningEffort: reasoning,
          taskMcpServers: "$FX_HOME/mcp.json, plain HTTP through a 127.0.0.1 relay",
          sha256: { x64: FX_RELEASES.x64.sha256, arm64: FX_RELEASES.arm64.sha256 },
        },
        settings: fxSettings(version, reasoning),
        arch: (key) =>
          nodeArchBundles(ctx.cacheDir, `fx-${key}`, async (dir, arch) => {
            const { target, sha256 } = FX_RELEASES[arch];
            const url = `https://releases.fx.sh/v${version}/fx-${target}.tar.gz`;
            await extractVerified(dir, { url, sha256, name: url }, "-xzf", ["fx"]);
            await chmod(join(dir, "fx"), 0o755);
          }),
      });
    },
  });
}

/**
 * fx 0.0.18 has no setting that removes its web_fetch and exa_search tools in `fx ask` (agent
 * profiles are interactive-only, and `--full-access` bypasses permission rules), so they stay on
 * and are recorded, keeping these baselines apart from runs without web tools.
 */
export function fxSettings(version: string, reasoning: ReasoningLevel): HarnessSettings {
  return { version, reasoning, nodeVersion: NODE_VERSION, usageSemantics: 2, webAccess: true };
}

export function mapFxModel(model: string): string {
  return gatewayModel("fx", model);
}

/**
 * The task's MCP servers as fx's profile `mcp.json`, with each server in `relayed` at its relay's
 * URL. fx-mcp.mjs writes this into the run's harness-owned `$FX_HOME`, which `fx ask` reads in
 * place of `~/.fx` without an approval step. Server names follow fx's own rule, which keeps its
 * tool names `mcp_<server>_<tool>`. The harness renders it while preparing, so a server fx cannot
 * configure fails the job before any trial.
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

${renderFxMcpConfig}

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

export const RUN_SH = script("fx-run.sh");
