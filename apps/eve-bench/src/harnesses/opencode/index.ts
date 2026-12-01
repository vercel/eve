import { copyFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Harness, ReasoningLevel } from "../../core/harness.ts";
import { REASONING_LEVELS } from "../../core/harness.ts";
import type { McpServer } from "../../core/task.ts";
import { ensureTool, exists, extractVerified, NODE_VERSION, nodeArchBundles } from "../bundle.ts";
import { assertPinned, gatewayModel, prepareScriptBundle, script, scriptHarness } from "../cli.ts";
import { SUPERVISE_MJS, withAgentTimeout } from "../runtime.ts";

const OPENCODE_VERSION = "2.4.2";
/** SHA-256 of the npm platform tarballs `@opencode/cli-linux-<arch>@<version>`; their sha512 integrity matches the registry's. */
const RELEASES = {
  x64: { sha256: "99d288cb5c68411622cbd5a5629afb8f07110cd0a748d7cdd7eb34b08cf56f5a" },
  arm64: { sha256: "d0847f587adca7339c69e22631c50edd6e4f97dee99cec8596e1ec810b98ae95" },
} as const;

export interface OpenCodeHarnessOptions {
  readonly version?: string;
  readonly reasoning: ReasoningLevel;
}

export interface OpenCodeResult {
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly failure?: { readonly type: string; readonly message: string };
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens: number;
    readonly costUsd?: number;
  };
  /** Present when an event shows opencode received a model response, even without usage. */
  readonly reachedModel?: true;
  /** From the session export only: the event stream omits the final step. */
  readonly overhead?: {
    readonly firstStepInputTokens?: number;
    readonly modelSteps: number;
    readonly toolCalls: Record<string, number>;
  };
}

export function createOpenCodeHarness(options: OpenCodeHarnessOptions): Harness {
  const version = options.version ?? OPENCODE_VERSION;
  const { reasoning } = options;
  assertPinned("OpenCode", version, OPENCODE_VERSION);
  return scriptHarness({
    name: "opencode",
    envPrefix: "OPENCODE",
    model: mapOpenCodeModel,
    env: (ctx) => ({
      OPENCODE_MCP_SERVERS: JSON.stringify(ctx.mcpServers),
      OPENCODE_REASONING: reasoning,
    }),
    prepare: (ctx) =>
      prepareScriptBundle(ctx, {
        name: "opencode",
        identity: [
          `opencode:${version}`,
          `reasoning:${reasoning}`,
          `node:${NODE_VERSION}`,
          JSON.stringify(RELEASES),
        ],
        files: {
          "run.sh": RUN_SH,
          "config-writer.mjs": CONFIG_WRITER_MJS,
          "result.mjs": RESULT_MJS,
          "supervise.mjs": SUPERVISE_MJS,
        },
        provenance: {
          opencodeVersion: version,
          reasoning,
          nodeVersion: NODE_VERSION,
          packaging: "official-npm-platform-binary",
          releaseSha256: { x64: RELEASES.x64.sha256, arm64: RELEASES.arm64.sha256 },
          provider:
            "anthropic/* through built-in anthropic on AI Gateway's Anthropic Messages API; others through built-in vercel (AI Gateway)",
          modelsFetch: "disabled; the catalog compiled into the pinned binary",
          instruction:
            "stdin, verbatim and once (argument messages are quote-wrapped, and arguments after -- are sent twice)",
        },
        settings: {
          version,
          reasoning,
          nodeVersion: NODE_VERSION,
          usageSemantics: 2,
          instruction: "stdin",
        },
        arch: () =>
          nodeArchBundles(
            ctx.cacheDir,
            `opencode-v${version}-node-v${NODE_VERSION}`,
            async (dir, arch) => {
              const cached = join(ctx.cacheDir, `opencode-v${version}-node-v${NODE_VERSION}`, arch);
              const filename = `cli-linux-${arch}-${version}.tgz`;
              const url = `https://registry.npmjs.org/@opencode/cli-linux-${arch}/-/${filename}`;
              await ensureTool(cached, "opencode", async (building) => {
                const download = { url, sha256: RELEASES[arch].sha256, name: filename };
                await extractVerified(building, download, "-xzf", ["package/bin/opencode"]);
                const binary = join(building, "package", "bin", "opencode");
                if (!(await exists(binary)))
                  throw new Error(`${filename} did not contain package/bin/opencode`);
                await rename(binary, join(building, "opencode"));
                await rm(join(building, "package"), { recursive: true, force: true });
              });
              await copyFile(join(cached, "opencode"), join(dir, "opencode"));
            },
          ),
      }),
  });
}

/**
 * Maps an AI Gateway model ID to the opencode model reference the run passes to `-m`.
 *
 * Anthropic models use opencode's built-in `anthropic` provider pointed at AI Gateway's Anthropic
 * Messages API, under Anthropic's own model ID. Through the built-in `vercel` provider, opencode
 * 2.0.20 keeps only the `gateway` entry of each response's provider metadata, so it drops the
 * signature Anthropic puts on every thinking block. Unsigned thinking cannot be resent, so the
 * model re-derives its reasoning on each step: about 3.5x the reasoning tokens on a DeepSWE task.
 * The `anthropic` provider keeps the signature, and it also marks the prompt for caching, which
 * the `vercel` provider does not. Other models keep the `vercel` provider.
 */
export function mapOpenCodeModel(model: string): string {
  gatewayModel("OpenCode", model, /^[^/\s]+\/[^\s#]+$/u);
  const anthropic = /^anthropic\/([^/]+)$/u.exec(model);
  return anthropic ? `anthropic/${anthropic[1]!.replaceAll(".", "-")}` : `vercel/${model}`;
}

/**
 * The per-run config carries the task's MCP servers, points the `anthropic` provider at AI
 * Gateway (see mapOpenCodeModel), and turns web search off. Web search asks the user to pick a
 * provider on first use; nobody can answer in a trial, so the search fails and `run` exits 1 even
 * when the session succeeds. Turning it off is that question's own "Disable web search" answer,
 * and keeps a search from finding a task's upstream fix.
 */
export function renderOpenCodeConfig(mcpServers: readonly McpServer[]): string {
  const mcp: Record<string, { type: "remote"; url: string }> = {};
  for (const server of mcpServers) {
    if (!server || typeof server !== "object") throw new Error("Invalid OpenCode MCP server");
    if (server.transport !== "streamable-http") {
      throw new Error(`OpenCode only supports streamable-http MCP servers: ${server.name}`);
    }
    if (
      typeof server.name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(server.name) ||
      server.name in mcp
    ) {
      throw new Error(`Invalid or duplicate OpenCode MCP server name: ${server.name}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(server.url);
    } catch {
      throw new Error(`Invalid OpenCode MCP server URL for ${server.name}: ${server.url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`OpenCode MCP server URL must use HTTP(S): ${server.url}`);
    }
    mcp[server.name] = { type: "remote", url: server.url };
  }
  const config = {
    websearch: false,
    provider: { anthropic: { options: { baseURL: "https://ai-gateway.vercel.sh/v1" } } },
    ...(Object.keys(mcp).length ? { mcp } : {}),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Returns the last completed assistant text part emitted by `opencode run --format json`. */
export function findFinalOpenCodeAssistantText(contents: string): string | undefined {
  let answer: string | undefined;
  for (const line of contents.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event) || event.type !== "text" || !isRecord(event.part)) continue;
    if (event.part.type === "text" && typeof event.part.text === "string") answer = event.part.text;
  }
  return answer;
}

/** The session `opencode run --format json` reported, whose export holds the run's usage. */
export function findOpenCodeSessionId(contents: string): string | undefined {
  for (const line of contents.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      isRecord(event) &&
      typeof event.sessionID === "string" &&
      /^ses_[A-Za-z0-9]+$/u.test(event.sessionID)
    ) {
      return event.sessionID;
    }
  }
  return undefined;
}

/**
 * Derives the result from the `run --format json` events and, when present, the session's
 * `session export`. The stream emits no step_finish for the final step, so its usage is only in
 * the export; summed step_finish events stand in when there is no export (a CLI killed at start).
 */
export function deriveOpenCodeResult(
  contents: string,
  exitCode: number,
  sessionExport?: string,
): OpenCodeResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let everyStepPriced = true;
  let hasUsage = false;
  let reached = false;
  let hasError = false;
  let failure: OpenCodeResult["failure"];

  // OpenCode splits the prompt into uncached input and cache read/write, and reports
  // reasoning apart from output; add them back to match the Usage semantics.
  const add = (tokens: Record<string, unknown> | undefined, cost: number | undefined) => {
    const cache = tokens && isRecord(tokens.cache) ? tokens.cache : undefined;
    const input = numberValue(tokens?.input);
    const output = numberValue(tokens?.output);
    const reasoning = numberValue(tokens?.reasoning);
    const cached = numberValue(cache?.read);
    const cacheWrite = numberValue(cache?.write);
    if (input === undefined && output === undefined && cached === undefined && cost === undefined)
      return;
    hasUsage = true;
    inputTokens += (input ?? 0) + (cached ?? 0) + (cacheWrite ?? 0);
    outputTokens += (output ?? 0) + (reasoning ?? 0);
    cachedTokens += cached ?? 0;
    costUsd += cost ?? 0;
    if (cost === undefined) everyStepPriced = false;
  };

  let session: Record<string, unknown> | undefined;
  let overhead: OpenCodeResult["overhead"];
  try {
    const parsed: unknown = sessionExport ? JSON.parse(sessionExport) : undefined;
    if (isRecord(parsed) && isRecord(parsed.info) && isRecord(parsed.info.tokens)) {
      session = parsed.info;
      if (Array.isArray(parsed.messages)) overhead = deriveOpenCodeOverhead(parsed.messages);
    }
  } catch {
    session = undefined;
  }
  if (session) add(session.tokens as Record<string, unknown>, numberValue(session.cost));

  for (const line of contents.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === "error") {
      hasError = true;
      const error = isRecord(event.error) ? event.error : event;
      const data = isRecord(error.data) ? error.data : undefined;
      const type = error.name ?? error.type ?? event.type;
      const message = data?.message ?? error.message;
      if (
        typeof type === "string" &&
        type.trim() &&
        typeof message === "string" &&
        message.trim()
      ) {
        failure = { type, message };
      }
    }
    // Text, reasoning, and tool parts are model output; a finished step is a completed model call.
    if (
      ["text", "reasoning", "tool_use", "step_finish"].includes(event.type as string) &&
      isRecord(event.part)
    )
      reached = true;
    if (session || event.type !== "step_finish" || !isRecord(event.part)) continue;
    add(isRecord(event.part.tokens) ? event.part.tokens : undefined, numberValue(event.part.cost));
  }

  // A total missing any step's cost would understate spend, so it is no measurement, and neither
  // is the zero OpenCode reports for a model its catalog does not price.
  const priced = everyStepPriced && costUsd > 0;
  const usage: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    costUsd?: number;
  } = {
    inputTokens,
    outputTokens,
    cachedTokens,
  };
  if (priced) usage.costUsd = costUsd;
  const result: { -readonly [K in keyof OpenCodeResult]: OpenCodeResult[K] } = {
    status: exitCode === 0 && !hasError ? "completed" : "failed",
    exitCode,
  };
  if (hasUsage) result.usage = usage;
  if (reached) result.reachedModel = true;
  if (overhead) result.overhead = overhead;
  if (failure) result.failure = failure;
  return result;
}

/**
 * Root-session overhead from a `session export`: each assistant message with tokens is one model
 * step, and its `tool` content items are the calls it made. Code mode's `execute` counts as the
 * tool calls it ran (`state.metadata.toolCalls`), or once when it ran none, so its MCP work counts
 * like the direct calls other harnesses make. Child sessions (the task tool) are exported
 * separately and not counted.
 */
export function deriveOpenCodeOverhead(
  messages: readonly unknown[],
): NonNullable<OpenCodeResult["overhead"]> {
  let modelSteps = 0;
  let firstStepInputTokens: number | undefined;
  const toolCalls = new Map<string, number>();
  const count = (name: string) => toolCalls.set(name, (toolCalls.get(name) ?? 0) + 1);
  for (const message of messages) {
    if (!isRecord(message) || message.type !== "assistant" || !isRecord(message.tokens)) continue;
    modelSteps += 1;
    if (modelSteps === 1) {
      const cache = isRecord(message.tokens.cache) ? message.tokens.cache : {};
      const parts = [message.tokens.input, cache.read, cache.write].map(numberValue);
      // Same sum as the usage total: uncached input plus cache reads and writes.
      if (parts[0] !== undefined)
        firstStepInputTokens = parts.reduce<number>((total, value) => total + (value ?? 0), 0);
    }
    for (const part of Array.isArray(message.content) ? message.content : []) {
      if (!isRecord(part) || part.type !== "tool" || typeof part.name !== "string" || !part.name)
        continue;
      const metadata =
        part.name === "execute" && isRecord(part.state) && isRecord(part.state.metadata)
          ? part.state.metadata
          : undefined;
      const inner = (Array.isArray(metadata?.toolCalls) ? metadata.toolCalls : [])
        .map((call: unknown) => (isRecord(call) && typeof call.tool === "string" ? call.tool : ""))
        .filter(Boolean);
      if (inner.length) for (const name of inner) count(name);
      else count(part.name);
    }
  }
  const overhead: {
    firstStepInputTokens?: number;
    modelSteps: number;
    toolCalls: Record<string, number>;
  } = {
    modelSteps,
    toolCalls: Object.fromEntries(toolCalls),
  };
  if (firstStepInputTokens !== undefined) overhead.firstStepInputTokens = firstStepInputTokens;
  return overhead;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const CONFIG_WRITER_MJS = `import { writeFile } from "node:fs/promises";

${renderOpenCodeConfig}

const [destination] = process.argv.slice(2);
if (!destination) throw new Error("usage: config-writer.mjs <destination>");
const reasoning = process.env.OPENCODE_REASONING || undefined;
if (reasoning !== undefined && !${JSON.stringify(REASONING_LEVELS)}.includes(reasoning)) throw new Error("Unsupported OpenCode reasoning value");
const mcpServers = JSON.parse(process.env.OPENCODE_MCP_SERVERS ?? "[]");
if (!Array.isArray(mcpServers)) throw new Error("OPENCODE_MCP_SERVERS must be a JSON array");
await writeFile(destination, renderOpenCodeConfig(mcpServers));
`;

const RUN_SH = script("opencode-run.sh");

const RESULT_MJS = `import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

${deriveOpenCodeResult.toString()}
${deriveOpenCodeOverhead.toString()}
${findFinalOpenCodeAssistantText.toString()}
${findOpenCodeSessionId.toString()}
${isRecord.toString()}
${numberValue.toString()}
${withAgentTimeout.toString()}

const [opencode, logsDir, answerPath, exitCodeValue] = process.argv.slice(2);
if (!opencode || !logsDir || !answerPath || exitCodeValue === undefined) {
  throw new Error("usage: result.mjs <opencode> <logs-dir> <answer> <exit-code>");
}
const contents = await readFile(join(logsDir, "events.ndjson"), "utf8");
const sessionId = findOpenCodeSessionId(contents);
let sessionExport;
if (sessionId) {
  try {
    const { stdout } = await promisify(execFile)(opencode, ["session", "export", "--standalone", sessionId], {
      timeout: 60_000, maxBuffer: 256 * 1024 * 1024,
    });
    sessionExport = stdout;
    await writeFile(join(logsDir, "session.json"), stdout);
  } catch (error) {
    // Usage then falls back to the streamed step_finish events.
    console.error("[eve-bench] could not export the opencode session: " + error.message);
  }
}
const derived = deriveOpenCodeResult(contents, Number(exitCodeValue), sessionExport);
const result = await withAgentTimeout(derived, join(logsDir, "agent-timeout.json"));
await writeFile(join(logsDir, "result.json"), JSON.stringify(result, null, 2) + "\\n");
// Not fatal: run.sh runs this under set -e, and a workdir the agent removed must not replace the CLI's exit status.
await writeFile(answerPath, findFinalOpenCodeAssistantText(contents) ?? "")
  .catch((error) => console.error("[eve-bench] could not write answer.json: " + error.message));
`;
