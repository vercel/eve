import { execFile } from "node:child_process";
import { cp, rm, writeFile } from "node:fs/promises";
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
import { buildBundle, hashInputs } from "./bundle.ts";
import { ensureNodeRuntime } from "./node-runtime.ts";
import { agentBudgetEnv, SUPERVISE_MJS, withAgentTimeout } from "./agent-deadline.ts";

const execFileAsync = promisify(execFile);
const CLAUDE_CODE_VERSION = "2.1.341";
const NODE_VERSION = "24.19.0";

export interface ClaudeCodeHarnessOptions {
  readonly version?: string;
  readonly reasoning?: ReasoningLevel;
}

export interface ClaudeCodeResult {
  readonly status: "completed" | "failed";
  readonly exitCode: number;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens: number;
    readonly costUsd?: number;
  };
  /** Present when the transcript shows a model response, even without usage. */
  readonly reachedModel?: true;
}

/** Packages the vanilla Claude Code CLI with a Linux Node runtime for each architecture. */
export function createClaudeCodeHarness(options: ClaudeCodeHarnessOptions = {}): Harness {
  const version = options.version ?? CLAUDE_CODE_VERSION;
  const reasoning = options.reasoning;
  return {
    name: "claude-code",
    supportsMcpServers: false,
    prepare: (ctx) => prepare(version, reasoning, ctx),
    command: (ctx) => `sh ${ctx.installDir}/run.sh`,
    env: (ctx: HarnessRunContext) => ({
      CLAUDE_CODE_INSTRUCTION_PATH: ctx.instructionPath,
      CLAUDE_CODE_LOGS_DIR: ctx.logsDir,
      CLAUDE_CODE_MODEL: mapClaudeCodeModel(ctx.model),
      CLAUDE_CODE_TASK_WORKDIR: ctx.taskWorkdir,
      ...(reasoning ? { CLAUDE_CODE_EFFORT: reasoning } : {}),
      ...agentBudgetEnv(ctx),
    }),
  };
}

export function mapClaudeCodeModel(model: string): string {
  const mapped = model.trim();
  if (!mapped) throw new Error("Claude Code model must not be empty");
  // AI Gateway's Claude Code endpoint accepts the underlying gateway id directly.
  return mapped;
}

/**
 * Derives result.json from the `--output-format stream-json` transcript. Its final `result` event
 * carries the run's usage and cost. A run stopped before that event still has its assistant
 * events: they show a model response and carry each response's usage, but no cost.
 */
export function deriveClaudeCodeResult(transcript: string, exitCode: number): ClaudeCodeResult {
  const events = claudeCodeEvents(transcript);
  const record = events.findLast((event) => event.type === "result");
  const failed = exitCode !== 0 || record?.is_error === true;
  const usage = record ? asRecord(record.usage) : assistantUsage(events);
  const input = number(usage?.input_tokens);
  const cacheCreation = number(usage?.cache_creation_input_tokens);
  const cacheRead = number(usage?.cache_read_input_tokens);
  const outputTokens = number(usage?.output_tokens);
  const costUsd = number(record?.total_cost_usd);
  // Tokens stand on their own; a missing cost is no measurement, never a reason to drop usage.
  const counted = [input, cacheCreation, cacheRead, outputTokens].every(
    (value) => value !== undefined,
  );
  const tokens = (input ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0) + (outputTokens ?? 0);
  // Claude Code reports a failed API request as a synthetic assistant message, never as a model response.
  const reached =
    tokens > 0 ||
    (!failed && (number(record?.num_turns) ?? 0) > 0) ||
    events.some((event) => {
      const message = asRecord(event.message);
      return (
        event.type === "assistant" &&
        typeof message?.model === "string" &&
        message.model !== "<synthetic>"
      );
    });
  const result: { -readonly [K in keyof ClaudeCodeResult]: ClaudeCodeResult[K] } = {
    status: failed ? "failed" : "completed",
    exitCode,
  };
  if (counted) {
    const normalizedUsage: {
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd?: number;
    } = {
      inputTokens: input! + cacheCreation! + cacheRead!,
      outputTokens: outputTokens!,
      cachedTokens: cacheRead!,
    };
    if (costUsd !== undefined) normalizedUsage.costUsd = costUsd;
    result.usage = normalizedUsage;
  }
  if (reached) result.reachedModel = true;
  return result;
}

/**
 * The usage of every model response in the assistant events, in the result event's shape, or
 * undefined without any. Claude Code splits one response across several assistant events that
 * share its message id, each repeating that response's usage so far, so only the last usage of each
 * id is counted. A response that omits a cache count contributes 0 for it.
 */
function assistantUsage(events: Record<string, unknown>[]): Record<string, number> | undefined {
  const byMessage = new Map<unknown, Record<string, unknown>>();
  for (const event of events) {
    const message = asRecord(event.message);
    const usage = asRecord(message?.usage);
    if (event.type !== "assistant" || !usage || message?.id === undefined) continue;
    if (number(usage.input_tokens) === undefined || number(usage.output_tokens) === undefined)
      continue;
    byMessage.set(message.id, usage);
  }
  if (byMessage.size === 0) return undefined;
  const sum = (key: string) =>
    [...byMessage.values()].reduce((total, usage) => total + (number(usage[key]) ?? 0), 0);
  return {
    input_tokens: sum("input_tokens"),
    cache_creation_input_tokens: sum("cache_creation_input_tokens"),
    cache_read_input_tokens: sum("cache_read_input_tokens"),
    output_tokens: sum("output_tokens"),
  };
}

/** The final assistant message: the `result` text of Claude Code's terminal result event. */
export function findClaudeCodeAnswer(transcript: string): string | undefined {
  const record = claudeCodeEvents(transcript).findLast((event) => event.type === "result");
  return typeof record?.result === "string" ? record.result : undefined;
}

/** The JSON objects of a transcript, one per line; other lines are CLI diagnostics. */
function claudeCodeEvents(transcript: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    try {
      const event = asRecord(JSON.parse(line));
      if (event) events.push(event);
    } catch {
      /* Not JSON. */
    }
  }
  return events;
}

async function prepare(
  version: string,
  reasoning: ReasoningLevel | undefined,
  ctx: HarnessPrepareContext,
): Promise<HarnessBundle> {
  const key = (
    await hashInputs(
      "claude-code",
      version,
      reasoning ?? "",
      NODE_VERSION,
      RUN_SH,
      RESULT_WRITER,
      SUPERVISE_MJS,
    )
  ).slice(0, 16);
  const provenance = {
    key,
    version,
    ...(reasoning ? { reasoning } : {}),
    nodeVersion: NODE_VERSION,
  };
  const node = await ensureNodeRuntime(ctx.cacheDir, NODE_VERSION);
  const dir = await buildBundle(ctx.cacheDir, `claude-code-${key}`, async (building) => {
    const app = join(building, "app");
    await npmInstall(app, `@anthropic-ai/claude-code@${version}`);
    // Current npm releases install a host-native executable; only Linux artifacts belong in the bundle.
    await rm(app, { recursive: true, force: true });
    await writeFile(join(building, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(building, "write-result.mjs"), RESULT_WRITER);
    await writeFile(join(building, "supervise.mjs"), SUPERVISE_MJS);
    await writeFile(join(building, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    // TODO(mcp): generate Claude Code's --mcp-config when run-context server data is staged.
  });
  const arch = {
    x64: await prepareArch(ctx.cacheDir, key, version, "x64", node.x64),
    arm64: await prepareArch(ctx.cacheDir, key, version, "arm64", node.arm64),
  };
  return { dir, arch, provenance, settings: claudeCodeSettings(version, reasoning) };
}

/** Records the pinned version and optional reasoning effort forwarded via `--effort`. */
export function claudeCodeSettings(version: string, reasoning?: ReasoningLevel): HarnessSettings {
  return {
    version,
    ...(reasoning ? { reasoning } : {}),
    nodeVersion: NODE_VERSION,
    usageSemantics: 2,
  };
}

async function prepareArch(
  cacheDir: string,
  key: string,
  version: string,
  arch: "x64" | "arm64",
  nodeDir: string,
): Promise<string> {
  return buildBundle(cacheDir, `claude-code-${key}-linux-${arch}`, async (building) => {
    const app = join(building, "app");
    const packageName = `@anthropic-ai/claude-code-linux-${arch}`;
    // npm verifies the official package's registry integrity checksum during this cross-platform install.
    await npmInstall(app, `${packageName}@${version}`, true);
    await cp(join(app, "node_modules", packageName, "claude"), join(building, "claude"));
    await cp(join(nodeDir, "node"), join(building, "node"));
    await rm(app, { recursive: true, force: true });
    await writeFile(join(building, "run.sh"), "", { mode: 0o755 });
  });
}

async function npmInstall(prefix: string, spec: string, force = false): Promise<void> {
  await execFileAsync("npm", ["install", ...(force ? ["--force"] : []), "--prefix", prefix, spec], {
    // The ticket requires the current latest pin even during npm's local fresh-release quarantine.
    env: { ...process.env, npm_config_min_release_age: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export const RUN_SH = `#!/bin/sh
set -u
dir=$(cd "$(dirname "$0")" && pwd)
: "\${AI_GATEWAY_API_KEY:?AI_GATEWAY_API_KEY is required}"
export ANTHROPIC_BASE_URL="https://ai-gateway.vercel.sh/claude-code"
export ANTHROPIC_AUTH_TOKEN="$AI_GATEWAY_API_KEY"
export ANTHROPIC_API_KEY=""
export IS_SANDBOX=1
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
export CLAUDE_CONFIG_DIR="$CLAUDE_CODE_LOGS_DIR/config"
mkdir -p "$CLAUDE_CONFIG_DIR"
transcript="$CLAUDE_CODE_LOGS_DIR/transcript.ndjson"
# stream-json (which -p accepts only with --verbose) writes each message as it happens, so a run
# stopped at its deadline still shows whether the model answered.
if [ -n "\${CLAUDE_CODE_EFFORT:-}" ]; then
  set -- --effort "$CLAUDE_CODE_EFFORT"
else
  set --
fi
"$dir/arch/node" "$dir/supervise.mjs" "$CLAUDE_CODE_LOGS_DIR/agent-timeout.json" "$dir/arch/claude" "$@" -p --dangerously-skip-permissions --output-format stream-json --verbose --model "$CLAUDE_CODE_MODEL" "$(cat "$CLAUDE_CODE_INSTRUCTION_PATH")" > "$transcript"
exit_code=$?
cat "$transcript"
"$dir/arch/node" "$dir/write-result.mjs" "$transcript" "$CLAUDE_CODE_LOGS_DIR/result.json" "$CLAUDE_CODE_TASK_WORKDIR/answer.json" "$exit_code" "$CLAUDE_CODE_LOGS_DIR/agent-timeout.json"
exit "$exit_code"
`;

export const RESULT_WRITER = `import { readFile, writeFile } from "node:fs/promises";

${deriveClaudeCodeResult.toString()}
${assistantUsage.toString()}
${findClaudeCodeAnswer.toString()}
${claudeCodeEvents.toString()}
${asRecord.toString()}
${number.toString()}
${withAgentTimeout.toString()}

const [transcriptPath, resultPath, answerPath, exitCodeText, timeoutPath] = process.argv.slice(2);
const transcript = await readFile(transcriptPath, "utf8").catch(() => "");
const result = await withAgentTimeout(deriveClaudeCodeResult(transcript, Number(exitCodeText)), timeoutPath);
await writeFile(resultPath, JSON.stringify(result, null, 2) + "\\n");
await writeFile(answerPath, findClaudeCodeAnswer(transcript) ?? "")
  .catch((error) => console.error("[eve-bench] could not write answer.json: " + error.message));
`;
