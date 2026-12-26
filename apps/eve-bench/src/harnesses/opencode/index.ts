import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type {
  Harness,
  HarnessBundle,
  HarnessPrepareContext,
  HarnessRunContext,
  ReasoningLevel,
} from "../../core/harness.ts";
import { REASONING_LEVELS } from "../../core/harness.ts";
import type { McpServer } from "../../core/task.ts";
import { buildBundle, hashInputs } from "../bundle.ts";
import { ensureNodeRuntime, NODE_VERSION, type NodeRuntimeArch } from "../node-runtime.ts";
import { agentBudgetEnv, SUPERVISE_MJS, withAgentTimeout } from "../agent-deadline.ts";

const execFileAsync = promisify(execFile);
const OPENCODE_VERSION = "2.4.2";
const ARCHES = ["x64", "arm64"] as const;
/** SHA-256 of the npm platform tarballs `@opencode/cli-linux-<arch>@<version>`; their sha512 integrity matches the registry's. */
const RELEASES: Readonly<Record<NodeRuntimeArch, { readonly sha256: string }>> = {
  x64: { sha256: "99d288cb5c68411622cbd5a5629afb8f07110cd0a748d7cdd7eb34b08cf56f5a" },
  arm64: { sha256: "d0847f587adca7339c69e22631c50edd6e4f97dee99cec8596e1ec810b98ae95" },
};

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
  if (version !== OPENCODE_VERSION) {
    throw new Error(
      `unsupported OpenCode version ${version}; checksums are pinned for ${OPENCODE_VERSION}`,
    );
  }

  return {
    name: "opencode",
    prepare: (ctx) => prepare(version, options.reasoning, ctx),
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx: HarnessRunContext) => ({
      OPENCODE_INSTRUCTION_PATH: ctx.instructionPath,
      OPENCODE_LOGS_DIR: ctx.logsDir,
      OPENCODE_MODEL: mapOpenCodeModel(ctx.model),
      OPENCODE_MCP_SERVERS: JSON.stringify(ctx.mcpServers),
      OPENCODE_REASONING: options.reasoning,
      OPENCODE_TASK_WORKDIR: ctx.taskWorkdir,
      ...agentBudgetEnv(ctx),
    }),
  };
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
  if (!/^[^/\s]+\/[^\s#]+$/u.test(model)) {
    throw new Error(`OpenCode model must use provider/model format: ${model}`);
  }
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
export function renderOpenCodeConfig(
  mcpServers: readonly McpServer[],
  vercelModels?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string {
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
  const provider: Record<string, unknown> = {
    anthropic: { options: { baseURL: "https://ai-gateway.vercel.sh/v1" } },
  };
  if (vercelModels && Object.keys(vercelModels).length > 0) {
    provider.vercel = { models: vercelModels };
  }
  const config: Record<string, unknown> = {
    websearch: false,
    provider,
  };
  if (Object.keys(mcp).length > 0) config.mcp = mcp;
  return `${JSON.stringify(config, null, 2)}\n`;
}

const MODELS_DEV_CATALOG_URL = "https://models.dev/api.json";
const AI_GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";
const CATALOG_FETCH_TIMEOUT_MS = 15_000;
const MIN_COMPILED_OPENCODE_BINARY_BYTES = 1_000_000;

/**
 * Resolves a `provider.vercel.models[model]` definition for an AI Gateway model absent from the
 * pinned OpenCode binary's compiled catalog. Prefers `models.dev` (OpenCode's native catalog
 * format, including pricing and reasoning options) and falls back to AI Gateway's `/v1/models`.
 */
export async function fetchOpenCodeVercelModelEntry(
  model: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<Record<string, unknown>> {
  const fromModelsDev = await tryFetchModelsDevVercelEntry(model, fetchImpl);
  if (fromModelsDev) return fromModelsDev;
  const fromGateway = await tryFetchGatewayVercelEntry(model, fetchImpl);
  if (fromGateway) return fromGateway;
  throw new Error(
    `OpenCode model "${model}" is not in the pinned binary's catalog and was not found in models.dev or AI Gateway`,
  );
}

async function tryFetchModelsDevVercelEntry(
  model: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchImpl(MODELS_DEV_CATALOG_URL, {
      signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isRecord(payload.vercel) || !isRecord(payload.vercel.models)) {
      return undefined;
    }
    const entry = payload.vercel.models[model];
    return isRecord(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

async function tryFetchGatewayVercelEntry(
  model: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchImpl(AI_GATEWAY_MODELS_URL, {
      signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined;
    const raw = payload.data.find((entry) => isRecord(entry) && entry.id === model);
    if (!isRecord(raw)) return undefined;
    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === "string")
      : [];
    const context = numberValue(raw.context_window) ?? 1_000_000;
    const maxTokens = numberValue(raw.max_tokens);
    const output = maxTokens && maxTokens < context ? maxTokens : Math.min(context, 65_536);
    const entry: Record<string, unknown> = {
      id: model,
      name: typeof raw.name === "string" && raw.name ? raw.name : model,
      attachment: tags.includes("file-input") || tags.includes("vision"),
      reasoning: tags.includes("reasoning") || Array.isArray(raw.reasoning_options),
      tool_call: true,
      structured_output: tags.includes("structured-output"),
      limit: { context, output },
      canonical_model_id: model,
    };
    if (Array.isArray(raw.reasoning_options)) entry.reasoning_options = raw.reasoning_options;
    const pricing = isRecord(raw.pricing) ? raw.pricing : undefined;
    const toPerMillion = (rawPrice: unknown): number | undefined => {
      const value = typeof rawPrice === "string" ? Number(rawPrice) : numberValue(rawPrice);
      return value !== undefined && Number.isFinite(value) && value >= 0
        ? value * 1_000_000
        : undefined;
    };
    const inputCost = toPerMillion(pricing?.input);
    const outputCost = toPerMillion(pricing?.output);
    const cacheReadCost = toPerMillion(pricing?.input_cache_read);
    if (inputCost !== undefined && outputCost !== undefined) {
      const cost: Record<string, number> = { input: inputCost, output: outputCost };
      if (cacheReadCost !== undefined) cost.cache_read = cacheReadCost;
      entry.cost = cost;
    }
    return entry;
  } catch {
    return undefined;
  }
}

const VERCEL_MODELS_MARKER = '"vercel":{"models":{';

/** Returns whether an OpenCode binary's embedded catalog lists `model` under `vercel.models`. */
export function compiledOpenCodeHasVercelModel(binary: Buffer, model: string): boolean {
  let pos = 0;
  while ((pos = binary.indexOf(VERCEL_MODELS_MARKER, pos)) !== -1) {
    const start = pos + VERCEL_MODELS_MARKER.length - 1;
    const end = findJsonObjectEnd(binary, start);
    if (end !== -1) {
      try {
        const models: unknown = JSON.parse(binary.subarray(start, end + 1).toString("utf8"));
        if (isRecord(models)) return Object.hasOwn(models, model);
      } catch {
        // Not the JSON catalog object; keep scanning.
      }
    }
    pos += VERCEL_MODELS_MARKER.length;
  }
  return false;
}

function findJsonObjectEnd(buffer: Buffer, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < buffer.length; i++) {
    const byte = buffer[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (byte === 0x5c) escaped = true;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) inString = true;
    else if (byte === 0x7b) depth++;
    else if (byte === 0x7d && --depth === 0) return i;
  }
  return -1;
}

async function resolveSupplementalVercelModels(
  opencodeBinaryPath: string,
  model: string,
): Promise<Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined> {
  if (!mapOpenCodeModel(model).startsWith("vercel/")) return undefined;
  const info = await stat(opencodeBinaryPath);
  if (info.size < MIN_COMPILED_OPENCODE_BINARY_BYTES) return undefined;
  const binary = await readFile(opencodeBinaryPath);
  if (compiledOpenCodeHasVercelModel(binary, model)) return undefined;
  return { [model]: await fetchOpenCodeVercelModelEntry(model) };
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

async function prepare(
  version: string,
  reasoning: OpenCodeHarnessOptions["reasoning"],
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const [nodeRuntime, opencodeRuntime] = await Promise.all([
    ensureNodeRuntime(ctx.cacheDir),
    ensureOpenCodeRuntime(ctx.cacheDir, version),
  ]);
  const vercelModels = await resolveSupplementalVercelModels(
    join(opencodeRuntime.x64, "opencode"),
    ctx.model,
  );
  const vercelModelsJson = vercelModels ? `${JSON.stringify(vercelModels, null, 2)}\n` : undefined;
  const keyInputs = [
    `opencode:${version}`,
    `reasoning:${reasoning}`,
    `node:${NODE_VERSION}`,
    JSON.stringify(RELEASES),
    RUN_SH,
    CONFIG_WRITER_MJS,
    RESULT_MJS,
    SUPERVISE_MJS,
  ];
  if (vercelModelsJson) keyInputs.push(`vercel-models:${vercelModelsJson}`);
  const key = (await hashInputs(...keyInputs)).slice(0, 16);
  const provenance = {
    key,
    opencodeVersion: version,
    reasoning,
    nodeVersion: NODE_VERSION,
    packaging: "official-npm-platform-binary",
    releaseSha256: Object.fromEntries(ARCHES.map((arch) => [arch, RELEASES[arch].sha256])),
    provider:
      "anthropic/* through built-in anthropic on AI Gateway's Anthropic Messages API; others through built-in vercel (AI Gateway)",
    modelsFetch: vercelModels
      ? `disabled; compiled binary catalog supplemented with ${ctx.model} in opencode.json`
      : "disabled; the catalog compiled into the pinned binary",
    instruction:
      "stdin, verbatim and once (argument messages are quote-wrapped, and arguments after -- are sent twice)",
  };
  const arch = Object.fromEntries(
    await Promise.all(
      ARCHES.map(async (name) => {
        const dir = join(ctx.cacheDir, `opencode-v${version}-node-v${NODE_VERSION}`, name);
        await mkdir(dir, { recursive: true });
        await Promise.all([
          copyFile(join(opencodeRuntime[name], "opencode"), join(dir, "opencode")),
          copyFile(join(nodeRuntime[name], "node"), join(dir, "node")),
        ]);
        await Promise.all([chmod(join(dir, "opencode"), 0o755), chmod(join(dir, "node"), 0o755)]);
        return [name, dir] as const;
      }),
    ),
  ) as Record<NodeRuntimeArch, string>;
  const bundleDir = await buildBundle(ctx.cacheDir, key, async (building) => {
    await writeFile(join(building, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(building, "config-writer.mjs"), CONFIG_WRITER_MJS);
    await writeFile(join(building, "result.mjs"), RESULT_MJS);
    await writeFile(join(building, "supervise.mjs"), SUPERVISE_MJS);
    if (vercelModelsJson) {
      await writeFile(join(building, "vercel-models.json"), vercelModelsJson);
    }
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  });
  return {
    dir: bundleDir,
    arch,
    provenance,
    // Earlier results sent the instruction twice, so they are not this configuration's baselines.
    settings: {
      version,
      reasoning,
      nodeVersion: NODE_VERSION,
      usageSemantics: 2,
      instruction: "stdin",
    },
  };
}

async function ensureOpenCodeRuntime(
  cacheDir: string,
  version: string,
): Promise<Record<NodeRuntimeArch, string>> {
  const root = join(cacheDir, `opencode-v${version}`);
  const runtimes = Object.fromEntries(ARCHES.map((arch) => [arch, join(root, arch)])) as Record<
    NodeRuntimeArch,
    string
  >;
  await mkdir(root, { recursive: true });
  await Promise.all(ARCHES.map((arch) => ensureOpenCodeBinary(root, version, arch)));
  return runtimes;
}

async function ensureOpenCodeBinary(
  root: string,
  version: string,
  arch: NodeRuntimeArch,
): Promise<void> {
  const destination = join(root, arch);
  if (await exists(join(destination, "opencode"))) return;

  const filename = `cli-linux-${arch}-${version}.tgz`;
  const url = `https://registry.npmjs.org/@opencode/cli-linux-${arch}/-/${filename}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to download ${url}: ${response.status}`);

  const archive = join(root, `${filename}.${randomUUID()}.download`);
  const building = `${destination}.${randomUUID()}.building`;
  try {
    await writeFile(archive, Buffer.from(await response.arrayBuffer()));
    const actual = await fileSha256(archive);
    const expected = RELEASES[arch].sha256;
    if (actual !== expected) {
      throw new Error(
        `Checksum mismatch for ${filename}: expected ${expected}, received ${actual}`,
      );
    }
    await mkdir(building, { recursive: true });
    await execFileAsync("tar", ["-xzf", archive, "-C", building, "package/bin/opencode"]);
    const binary = join(building, "package", "bin", "opencode");
    if (!(await exists(binary)))
      throw new Error(`${filename} did not contain package/bin/opencode`);
    await rename(binary, join(building, "opencode"));
    await rm(join(building, "package"), { recursive: true, force: true });
    await chmod(join(building, "opencode"), 0o755);
    await rm(destination, { recursive: true, force: true });
    await rename(building, destination);
  } finally {
    await rm(building, { recursive: true, force: true });
    await rm(archive, { force: true });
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const CONFIG_WRITER_MJS = `import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

${renderOpenCodeConfig.toString()}

const [destination] = process.argv.slice(2);
if (!destination) throw new Error("usage: config-writer.mjs <destination>");
const reasoning = process.env.OPENCODE_REASONING || undefined;
if (reasoning !== undefined && !${JSON.stringify(REASONING_LEVELS)}.includes(reasoning)) throw new Error("Unsupported OpenCode reasoning value");
const mcpServers = JSON.parse(process.env.OPENCODE_MCP_SERVERS ?? "[]");
if (!Array.isArray(mcpServers)) throw new Error("OPENCODE_MCP_SERVERS must be a JSON array");
let vercelModels;
try {
  vercelModels = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), "vercel-models.json"), "utf8"));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
await writeFile(destination, renderOpenCodeConfig(mcpServers, vercelModels));
`;

// --standalone gives the run a private server, so it never attaches to or starts the shared
// per-user background service; session export reads the same data directory afterwards.
const RUN_SH = `#!/bin/sh
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
: "\${OPENCODE_INSTRUCTION_PATH:?}"
: "\${OPENCODE_LOGS_DIR:?}"
: "\${OPENCODE_MODEL:?}"
: "\${OPENCODE_TASK_WORKDIR:?}"
: "\${AI_GATEWAY_API_KEY:?}"
# The anthropic provider reaches AI Gateway too, so it authenticates with the same key.
export ANTHROPIC_API_KEY="$AI_GATEWAY_API_KEY"
# The catalog compiled into the pinned binary replaces the models.dev fetch.
export OPENCODE_DISABLE_MODELS_FETCH=1
export OPENCODE_DISABLE_AUTOUPDATE=1
export XDG_CONFIG_HOME="$OPENCODE_LOGS_DIR/xdg-config"
export XDG_DATA_HOME="$OPENCODE_LOGS_DIR/xdg-data"
export XDG_STATE_HOME="$OPENCODE_LOGS_DIR/xdg-state"
export XDG_CACHE_HOME="$OPENCODE_LOGS_DIR/xdg-cache"
mkdir -p "$XDG_CONFIG_HOME/opencode" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
"$dir/arch/node" "$dir/config-writer.mjs" "$XDG_CONFIG_HOME/opencode/opencode.json"
cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$OPENCODE_LOGS_DIR/opencode.json"
model="$OPENCODE_MODEL"
if [ -n "\${OPENCODE_REASONING:-}" ]; then model="$model#$OPENCODE_REASONING"; fi
# The instruction goes on stdin, the only verbatim path: run joins its message arguments with
# each one containing a space wrapped in quotes (inner quotes escaped), and also re-appends
# everything after --, so an argument message reached the model quoted and twice.
set +e
"$dir/arch/node" "$dir/supervise.mjs" "$OPENCODE_LOGS_DIR/agent-timeout.json" "$dir/arch/opencode" run --standalone --format json --auto --thinking -m "$model" <"$OPENCODE_INSTRUCTION_PATH" >"$OPENCODE_LOGS_DIR/events.ndjson" 2>&1
code=$?
set -e
cat "$OPENCODE_LOGS_DIR/events.ndjson"
"$dir/arch/node" "$dir/result.mjs" "$dir/arch/opencode" "$OPENCODE_LOGS_DIR" "$OPENCODE_TASK_WORKDIR/answer.json" "$code"
exit "$code"
`;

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
