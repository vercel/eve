import {
  BASH_MAX_YIELD_SECONDS,
  BASH_YIELD_SECONDS,
  executeBashOnSandbox,
  resolveBashYieldSeconds,
  type BashInput,
} from "#execution/sandbox/bash.js";
import { frameworkTool, promotesToTask } from "./framework-tool.js";
import { toolOutput, type ToolModelOutput } from "#tools/model-output.js";
import { toolLabel } from "#tools/tool-label.js";
import { defineTool, type ToolDefinition } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

/** Input to the provided `bash` tool: the command to run and how long to wait for it. */
export interface BashToolInput {
  command: string;
  /**
   * Seconds to wait. Explicit values up to 120 kill the command on expiry;
   * omitting it or passing > 120 waits up to 120s then continues in a background task.
   */
  timeout?: number;
}

/**
 * Output of the provided `bash` tool. Commands that finish in time or expire
 * under an explicit `timeout` up to 120s return `completed` (exit 124 on
 * timeout). Longer commands promote to a background task during a turn, or
 * return `running` with `pid` and `outputDirectory` outside a promotable turn.
 */
export type BashToolOutput =
  | {
      status: "completed";
      exitCode: number;
      stderr: string;
      stdout: string;
      truncated: boolean;
    }
  | {
      status: "running";
      pid: number;
      outputDirectory: string;
      message: string;
      stderr: string;
      stdout: string;
      truncated: boolean;
    };

/** Configuration accepted by {@link createBashTool}. */
export interface BashToolOptions {
  /**
   * Seconds to wait before promoting a command without an explicit `timeout`
   * (or with `timeout > 120`) to a background task. Clamped to `[1, 120]`;
   * defaults to `120`.
   */
  readonly yieldSeconds?: number;
}

function createBashInputSchema(yieldSeconds: number) {
  return defineJsonSchema<BashToolInput>({
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute." },
      timeout: {
        type: "number",
        description: `Seconds to wait. Explicit values up to ${BASH_MAX_YIELD_SECONDS} kill on expiry; omit or pass >${BASH_MAX_YIELD_SECONDS} to wait up to ${yieldSeconds}s then continue as a background task.`,
      },
    },
    required: ["command"],
    additionalProperties: false,
  });
}

export const BASH_INPUT_SCHEMA = createBashInputSchema(BASH_YIELD_SECONDS);

export const BASH_OUTPUT_SCHEMA = defineJsonSchema<BashToolOutput>({
  oneOf: [
    {
      type: "object",
      properties: {
        status: { const: "completed" },
        exitCode: { type: "number" },
        stderr: { type: "string" },
        stdout: { type: "string" },
        truncated: { type: "boolean" },
      },
      required: ["status", "exitCode", "stderr", "stdout", "truncated"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        status: { const: "running" },
        pid: { type: "number" },
        outputDirectory: { type: "string" },
        message: { type: "string" },
        stderr: { type: "string" },
        stdout: { type: "string" },
        truncated: { type: "boolean" },
      },
      required: ["status", "pid", "outputDirectory", "message", "stderr", "stdout", "truncated"],
      additionalProperties: false,
    },
  ],
});

/**
 * Creates the framework-provided `bash` tool with custom options.
 *
 * Most agents use the default {@link bash} export directly; pass
 * `yieldSeconds` to promote long-running commands to background tasks sooner.
 */
export function createBashTool(
  options: BashToolOptions = {},
): ToolDefinition<BashToolInput, BashToolOutput> {
  const yieldSeconds = resolveBashYieldSeconds(options.yieldSeconds);
  return frameworkTool(
    defineTool({
      label: { start: (input) => toolLabel("Run", input.command) },
      description: `Execute a shell command in the workspace. Pass an explicit \`timeout\` (up to ${BASH_MAX_YIELD_SECONDS}s) to kill on expiry, or omit / pass >${BASH_MAX_YIELD_SECONDS}s to wait up to ${yieldSeconds}s then continue as a background task whose result arrives on completion. Returns stdout, then any stderr under \`[stderr]\` (or \`(no output)\`); non-zero exits end with \`[exit code: N]\`.`,
      execute: promotesToTask(async (input, ctx) => {
        const bashInput = input as BashInput;
        const onTimeout =
          bashInput.timeout !== undefined &&
          Number.isFinite(bashInput.timeout) &&
          bashInput.timeout <= BASH_MAX_YIELD_SECONDS
            ? "kill"
            : "background";
        return await executeBashOnSandbox(await ctx.getSandbox(), bashInput, {
          abortSignal: ctx.abortSignal,
          onTimeout,
          yieldSeconds,
        });
      }),
      inputSchema:
        yieldSeconds === BASH_YIELD_SECONDS
          ? BASH_INPUT_SCHEMA
          : createBashInputSchema(yieldSeconds),
      outputSchema: BASH_OUTPUT_SCHEMA,
      toModelOutput: bashModelOutput,
    }),
  );
}

/**
 * Framework-provided `bash` tool for running shell commands in the agent's sandbox.
 */
export const bash: ToolDefinition<BashToolInput, BashToolOutput> = createBashTool();

const BASH_OUTPUT_KEYS = new Set([
  "exitCode",
  "message",
  "outputDirectory",
  "pid",
  "status",
  "stderr",
  "stdout",
  "truncated",
]);

function bashModelOutput(output: unknown): ToolModelOutput {
  if (typeof output === "string") return toolOutput.text(output);
  if (!isBashResult(output)) return toolOutput.json(output);
  const text = [output.stdout, output.stderr && `[stderr]\n${output.stderr}`]
    .filter((stream) => stream.length > 0)
    .map((stream) => (stream.endsWith("\n") ? stream : `${stream}\n`))
    .join("\n");
  if (output.status === "running") return toolOutput.text(`${text}${output.message}`);
  if (output.exitCode !== 0) return toolOutput.errorText(`${text}[exit code: ${output.exitCode}]`);
  return toolOutput.text(text === "" ? "(no output)" : text);
}

function isBashResult(output: unknown): output is BashToolOutput {
  if (typeof output !== "object" || output === null) return false;
  const value = output as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => BASH_OUTPUT_KEYS.has(key)) &&
    typeof value.stdout === "string" &&
    typeof value.stderr === "string" &&
    ((value.status === "completed" && typeof value.exitCode === "number") ||
      (value.status === "running" && typeof value.message === "string"))
  );
}

export default bash;
