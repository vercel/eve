import { cp, rm } from "node:fs/promises";
import { join } from "node:path";

import type { Harness, HarnessSettings } from "../core/harness.ts";
import { execFileAsync, NODE_VERSION, nodeArchBundles } from "./bundle.ts";
import { prepareScriptBundle, script, scriptHarness } from "./cli.ts";
import { SUPERVISE_MJS, withAgentTimeout } from "./runtime.ts";

const CLAUDE_CODE_VERSION = "2.1.267";

export interface ClaudeCodeHarnessOptions {
  readonly version?: string;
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
  return scriptHarness({
    name: "claude-code",
    envPrefix: "CLAUDE_CODE",
    supportsMcpServers: false,
    model: mapClaudeCodeModel,
    prepare: (ctx) =>
      prepareScriptBundle(ctx, {
        name: "claude-code",
        identity: ["claude-code", version, NODE_VERSION],
        files: {
          "run.sh": RUN_SH,
          "write-result.mjs": RESULT_WRITER,
          "supervise.mjs": SUPERVISE_MJS,
        },
        provenance: { version, nodeVersion: NODE_VERSION },
        settings: claudeCodeSettings(version),
        arch: (key) =>
          nodeArchBundles(ctx.cacheDir, `claude-code-${key}`, async (dir, arch) => {
            const app = join(dir, "app");
            const packageName = `@anthropic-ai/claude-code-linux-${arch}`;
            await execFileAsync(
              "npm",
              ["install", "--force", "--prefix", app, `${packageName}@${version}`],
              {
                env: { ...process.env, npm_config_min_release_age: "0" },
                maxBuffer: 64 * 1024 * 1024,
              },
            );
            await cp(join(app, "node_modules", packageName, "claude"), join(dir, "claude"));
            await rm(app, { recursive: true, force: true });
          }),
      }),
  });
}

export function mapClaudeCodeModel(model: string): string {
  const mapped = model.trim();
  if (!mapped) throw new Error("Claude Code model must not be empty");
  return mapped;
}

/** The adapter passes no reasoning option, so Claude Code uses its own default and records no level. */
export function claudeCodeSettings(version: string): HarnessSettings {
  return { version, nodeVersion: NODE_VERSION, usageSemantics: 2 };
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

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

export const RUN_SH = script("claude-code-run.sh");
