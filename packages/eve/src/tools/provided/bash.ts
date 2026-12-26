import {
  BASH_MAX_YIELD_SECONDS,
  BASH_YIELD_SECONDS,
  cancelBashJobOnSandbox,
  executeBashOnSandbox,
  formatBashPromotionPreview,
  pollBashJobOnSandbox,
  resolveBashWaitSeconds,
  resolveBashYieldSeconds,
  timeoutBashJobOnSandbox,
  type BashInput,
  type BashJobHandoff,
} from "#sandbox/runtime/bash.js";
import { readActiveResumableStart } from "#execution/core/tool-registration.js";
import { renderTaskReceipt } from "#execution/tasks/render.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { TASK_CANCEL_TOOL_NAME } from "#protocol/task-tools.js";
import { frameworkTool } from "./framework-tool.js";
import { toolOutput } from "#tools/model-output-builders.js";
import type { ToolModelOutput } from "#tools/model-output.js";
import { toolLabel } from "#tools/tool-label.js";
import type { ToolDefinition } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

export { BASH_MAX_YIELD_SECONDS, BASH_YIELD_SECONDS, resolveBashYieldSeconds };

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

export interface BashToolOptions {
  readonly maxLineLength?: number;
  readonly maxOutputBytes?: number;
  readonly maxOutputLines?: number;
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

const MAX_BASH_TASK_MS = 30 * 60_000;
const BASH_TASK_TIMEOUT_MESSAGE = "Command timed out after 30 minutes and was killed.";

const bashOnTimeout = (timeout: number | undefined): "kill" | "background" =>
  timeout !== undefined && Number.isFinite(timeout) && timeout <= BASH_MAX_YIELD_SECONDS
    ? "kill"
    : "background";

export function createBashTool(
  options: BashToolOptions = {},
): ToolDefinition<BashToolInput, BashToolOutput> {
  const yieldSeconds = resolveBashYieldSeconds(options.yieldSeconds);
  const outputBudget = {
    ...(options.maxOutputBytes !== undefined && { maxBytes: options.maxOutputBytes }),
    ...(options.maxLineLength !== undefined && { maxLineLength: options.maxLineLength }),
    ...(options.maxOutputLines !== undefined && { maxLines: options.maxOutputLines }),
  };
  const executionBudget = {
    ...(options.maxOutputBytes !== undefined && { maxOutputBytes: options.maxOutputBytes }),
    ...(options.maxLineLength !== undefined && { maxLineLength: options.maxLineLength }),
    ...(options.maxOutputLines !== undefined && { maxOutputLines: options.maxOutputLines }),
  };
  return frameworkTool(
    Object.assign(
      defineResumableTool<
        BashToolInput,
        {
          readonly deadlineMs?: number;
          readonly directory: string;
          readonly pid: number;
          readonly previewStderr?: string;
          readonly previewStdout?: string;
          readonly waitSeconds?: number;
          readonly yieldDeadlineMs?: number;
        },
        BashToolOutput
      >({
        builtinId: "eve:bash",
        canBackground: true,
        description: `Execute a shell command in the workspace. Pass an explicit \`timeout\` (up to ${BASH_MAX_YIELD_SECONDS}s) to kill on expiry, or omit / pass >${BASH_MAX_YIELD_SECONDS}s to wait up to ${yieldSeconds}s then continue as a background task whose result arrives on completion. Returns stdout, then any stderr under \`[stderr]\` (or \`(no output)\`); non-zero exits end with \`[exit code: N]\`.`,
        detaches: true,
        execute: async (input, ctx) => {
          const bridged = readActiveResumableStart(ctx);
          if (bridged !== undefined) return (await bridged(input)) as BashToolOutput;
          const bashInput = input as BashInput;
          return await executeBashOnSandbox(await ctx.getSandbox(), bashInput, {
            ...executionBudget,
            abortSignal: ctx.abortSignal ?? (ctx as { readonly signal?: AbortSignal }).signal,
            onTimeout: bashOnTimeout(bashInput.timeout),
            yieldSeconds,
          });
        },
        inputSchema:
          yieldSeconds === BASH_YIELD_SECONDS
            ? BASH_INPUT_SCHEMA
            : createBashInputSchema(yieldSeconds),
        outputSchema: BASH_OUTPUT_SCHEMA,
        onCancel: async (state, ctx) => {
          await cancelBashJobOnSandbox(await ctx.getSandbox!(), state as BashJobHandoff);
        },
        onDetach: (state, ctx) => {
          const nowMs = ctx.now();
          const deadlineMs = state.deadlineMs ?? nowMs + MAX_BASH_TASK_MS;
          const nextState = { deadlineMs, directory: state.directory, pid: state.pid };
          const streams = [
            state.previewStdout ?? "",
            state.previewStderr ? `[stderr]\n${state.previewStderr}` : "",
          ]
            .filter((stream) => stream.length > 0)
            .map((stream) => (stream.endsWith("\n") ? stream : `${stream}\n`))
            .join("\n");
          const receipt = `${renderTaskReceipt({ id: ctx.callId, resumable: false, tool: "bash" })}\n${streams}Still running (pid ${state.pid}, output in ${state.directory}). Stop it with ${TASK_CANCEL_TOOL_NAME} if it appears hung.`;
          return {
            receipt,
            state: nextState,
            wait: { wakeAt: Math.min(nowMs + 2_000, deadlineMs) },
          };
        },
        onDiscardPending: (result, pendingOutput, transition) => {
          if (
            typeof result !== "object" ||
            result === null ||
            Array.isArray(result) ||
            pendingOutput.status !== "running"
          ) {
            return result;
          }
          const rec = result as Record<string, unknown>;
          if (
            rec.status !== "running" ||
            rec.pid !== pendingOutput.pid ||
            rec.outputDirectory !== pendingOutput.outputDirectory
          ) {
            return result;
          }
          const { message: _message, outputDirectory: _dir, pid: _pid, ...rest } = rec;
          const prevStderr = typeof rec.stderr === "string" ? rec.stderr : "";
          const timedOut = "detach" in transition;
          const note = timedOut
            ? "Command exceeded wait window and was stopped because the wrapper did not forward the running bash result directly."
            : "Command was interrupted by steering and stopped because the wrapper did not forward the running bash result directly.";
          const stderr =
            prevStderr === ""
              ? `${note}\n`
              : `${prevStderr.endsWith("\n") ? prevStderr : `${prevStderr}\n`}${note}\n`;
          return {
            ...rest,
            exitCode: timedOut ? 124 : 143,
            status: "completed",
            stderr,
            stdout: typeof rec.stdout === "string" ? rec.stdout : "",
            truncated: typeof rec.truncated === "boolean" ? rec.truncated : false,
          } as BashToolOutput;
        },
        onSteer: "keep",
        resume: async (state, _event, ctx) => {
          const sandbox = await ctx.getSandbox!();
          const polled = await pollBashJobOnSandbox(sandbox, state as BashJobHandoff, outputBudget);
          if (polled.status === "completed") return { done: polled.result };
          const nowMs = ctx.now();
          const deadlineMs = state.deadlineMs ?? nowMs + MAX_BASH_TASK_MS;
          if (nowMs >= deadlineMs) {
            return {
              done: await timeoutBashJobOnSandbox(
                sandbox,
                state as BashJobHandoff,
                BASH_TASK_TIMEOUT_MESSAGE,
                outputBudget,
              ),
              isError: true,
            };
          }
          if (state.yieldDeadlineMs !== undefined && nowMs >= state.yieldDeadlineMs) {
            const preview = formatBashPromotionPreview(
              {
                message: "",
                outputDirectory: state.directory,
                pid: state.pid,
                status: "running",
                stderr: state.previewStderr ?? "",
                stdout: state.previewStdout ?? "",
                truncated: false,
              },
              state.waitSeconds ?? yieldSeconds,
            );
            const receipt = `${renderTaskReceipt({ id: ctx.callId, resumable: false, tool: "bash" })}\n${preview}`;
            return {
              detach: {
                receipt,
                state: { deadlineMs, directory: state.directory, pid: state.pid },
                wait: { wakeAt: Math.min(nowMs + 2_000, deadlineMs) },
              },
            };
          }
          const nextWake = Math.min(
            nowMs + 5_000,
            deadlineMs,
            ...(state.yieldDeadlineMs !== undefined ? [state.yieldDeadlineMs] : []),
          );
          return {
            state: state.deadlineMs === undefined ? { ...state, deadlineMs } : state,
            wait: { wakeAt: nextWake },
          };
        },
        start: async (input, ctx) => {
          const bashInput = input as BashInput;
          const startedAtMs = ctx.now();
          const onTimeout = bashOnTimeout(bashInput.timeout);
          const result = await executeBashOnSandbox(await ctx.getSandbox!(), bashInput, {
            ...executionBudget,
            abortSignal: ctx.signal,
            onTimeout,
            yieldSeconds,
            ...(onTimeout === "background" &&
              ctx.yieldSignal !== undefined && { yieldSignal: ctx.yieldSignal }),
          });
          if (result.status === "completed") return { done: result };
          const { yieldedBySignal, ...runningOutput } = result;
          const waitSeconds = resolveBashWaitSeconds(bashInput.timeout, yieldSeconds);
          const nowMs = ctx.now();
          const deadlineMs = nowMs + MAX_BASH_TASK_MS;
          if (yieldedBySignal === true) {
            const yieldDeadlineMs = Math.min(startedAtMs + waitSeconds * 1_000, deadlineMs);
            return {
              pendingOutput: runningOutput,
              state: {
                deadlineMs,
                directory: result.outputDirectory,
                pid: result.pid,
                ...(result.stderr.length > 0 && { previewStderr: result.stderr }),
                ...(result.stdout.length > 0 && { previewStdout: result.stdout }),
                waitSeconds,
                yieldDeadlineMs,
              },
              wait: { wakeAt: Math.min(nowMs + 2_000, yieldDeadlineMs) },
            };
          }
          return {
            detach: {
              receipt: `${renderTaskReceipt({ id: ctx.callId, resumable: false, tool: "bash" })}\n${formatBashPromotionPreview(result, waitSeconds)}`,
              state: { deadlineMs, directory: result.outputDirectory, pid: result.pid },
              wait: { wakeAt: Math.min(nowMs + 2_000, deadlineMs) },
            },
            pendingOutput: runningOutput,
          };
        },
        toModelOutput: bashModelOutput,
      }),
      { label: { start: (input: BashToolInput) => toolLabel("Run", input.command) } },
    ),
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
