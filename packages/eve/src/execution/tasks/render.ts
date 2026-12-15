import type { AwaitingTask, TaskCancelResult, TaskWaitResult } from "#protocol/task-calls.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { formatDuration } from "#shared/format-duration.js";
import { defineJsonSchema } from "#tools/schema.js";

export const TASK_WAIT_DESCRIPTION = `Wait silently until a running task produces a <task_result>, a new message arrives, or timeoutSeconds pass (never stops a task). Call sparingly—only when withholding a reply while waiting; otherwise reply now and results still arrive automatically.`;

const TASK_WAIT_TIMEOUT_PREFIX = "Optional max wait in seconds (default 1800, no upper limit). ";

export const TASK_WAIT_TIMEOUT_DESCRIPTION = `${TASK_WAIT_TIMEOUT_PREFIX}Omit unless waiting >30m; don't poll with short timeouts.`;

const TASK_WAIT_CACHE_AWARE_TIMEOUT_DESCRIPTION = `${TASK_WAIT_TIMEOUT_PREFIX}Follow the prompt cache guidance; don't poll rapidly.`;

export interface TaskWaitInput {
  readonly timeoutSeconds?: number;
}

export function taskWaitInputSchema(cacheAware: boolean) {
  return defineJsonSchema<TaskWaitInput>({
    type: "object",
    properties: {
      timeoutSeconds: {
        type: "integer",
        minimum: 1,
        description: cacheAware
          ? TASK_WAIT_CACHE_AWARE_TIMEOUT_DESCRIPTION
          : TASK_WAIT_TIMEOUT_DESCRIPTION,
      },
    },
    additionalProperties: false,
  });
}

export const TASK_CANCEL_DESCRIPTION =
  "Stop a task's current work (any already-finished result still arrives). Ends agent/one-shot tasks; resumable tasks stay callable by taskId.";

const TASK_ID_SOURCE = 'from its "Started task" receipt or [Tasks] note';

export const TASK_CANCEL_TASK_ID_DESCRIPTION = `Task id to stop, ${TASK_ID_SOURCE}.`;

const TASK_SYSTEM_BLOCK_OPENING = [
  "Tasks",
  '- A call that returns "Started task <id>" is a task: it keeps working while you continue. Every agent call is a task.',
  "- Each result arrives once, in a <task_result> message. Until then you know nothing about it, so don't guess or report its result.",
  "- Ending your reply doesn't end your turn. While tasks work, eve holds your turn and calls you again with each result.",
];

const TASK_SYSTEM_BLOCK_CLOSING = [
  "- Don't redo work you delegated. Never use sleep or shell commands to wait for a task.",
  `- To correct or continue an agent, or any task that accepts more input, call its tool again with its taskId. A new message never stops your tasks: answer it if it asks you something, decide whether it changes the work, then keep each task, correct an agent by taskId, or stop a task with ${TASK_CANCEL_TOOL_NAME}.`,
  '- status="waiting_on_person" means the task is paused on a request the person answers in their own card (waitingOn names its kind). Don\'t redo or re-ask it; if the person asks about that work, tell them it is waiting on their answer.',
];

export const TASK_SYSTEM_BLOCK = [
  ...TASK_SYSTEM_BLOCK_OPENING,
  `- If the person asked for the result, or you have nothing to tell them until it arrives, call ${TASK_WAIT_TOOL_NAME}. Start every independent task first, then wait; do not send an interim confirmation in place of the requested result.`,
  "- If the person should hear from you now, for example to confirm work is underway when they don't need the result yet, reply. When results arrive, report them without repeating yourself.",
  ...TASK_SYSTEM_BLOCK_CLOSING,
].join("\n");

export const FINAL_REPLY_TASK_SYSTEM_BLOCK = [
  ...TASK_SYSTEM_BLOCK_OPENING,
  `- Only your final reply reaches your caller. While tasks work, call ${TASK_WAIT_TOOL_NAME} instead of replying. Start every independent task first, then wait.`,
  ...TASK_SYSTEM_BLOCK_CLOSING,
].join("\n");

export const TASK_TOOL_DESCRIPTION =
  "Runs asynchronously as a task (start independent calls together).";

export const SERVE_TOOL_DESCRIPTION =
  "Runs asynchronously as a task (start independent calls together). Pass taskId to send more input; omit to start a new task.";

export const AGENT_SERVE_TOOL_DESCRIPTION =
  "Runs asynchronously as a task with no prior conversation context. Batch independent calls before waiting; pass taskId only to follow up with an existing agent, or omit to start a new one.";

export const TASK_ID_INPUT_DESCRIPTION = `Existing task id (${TASK_ID_SOURCE}) to continue; omit to start a new task.`;

export const TASKS_NOTE_LABEL = "[Tasks]";

export const TASK_RESULT_TAG = "<task_result";

export const UNREADABLE_TASK_ERROR = "The task's state could not be read.";

const TASK_RESULTS_MAX_BYTES = 50 * 1024;
const TASK_RESULTS_MAX_LINES = 2_000;
const TRUNCATED_MARKER = "[truncated]";

export function renderTaskReceipt(task: {
  readonly id: string;
  readonly resumable: boolean;
  readonly tool: string;
}): string {
  const started = `Started task ${task.id}. Its result will arrive in a <task_result> message.`;
  if (!task.resumable) return started;
  return `${started} To send it another message, call ${task.tool} again with taskId ${task.id}.`;
}

export function renderTaskSentReceipt(taskId: string): string {
  return `Sent to task ${taskId}. Its reply will arrive in a <task_result> message.`;
}

export function renderUnknownTaskError(taskId: string, tool: string): string {
  return `No task "${taskId}" is available to ${tool}: it may have ended or belong to another tool. Start a new one by calling ${tool} without taskId.`;
}

export function renderUnknownCancelTaskError(taskId: string): string {
  return `No task "${taskId}" is in this session. Copy an id from a "Started task" receipt or the [Tasks] note.`;
}

export function renderTaskCancelResult(taskId: string, result: TaskCancelResult): string {
  if (result.status === "already_finished") return `${taskId} had no work to stop.`;
  if (!result.resumable) return `Stopped ${taskId}; it won't report back.`;
  return `Stopped ${taskId}'s current work; it won't report back. To give it new work, call ${result.tool} again with taskId ${taskId}.`;
}

export function renderTooManyTasksError(max: number, workingIds: readonly string[]): string {
  return `${String(max)} tasks are already working (${workingIds.join(", ")}). Wait with ${TASK_WAIT_TOOL_NAME} or stop one with ${TASK_CANCEL_TOOL_NAME}, then try again.`;
}

export function renderFinalOutputWhileWorkingError(workingIds: readonly string[]): string {
  return `You can't give your final reply while tasks you started are working (${workingIds.join(", ")}). Wait for their results with ${TASK_WAIT_TOOL_NAME}, or stop a task with ${TASK_CANCEL_TOOL_NAME}, then call ${REPLY_TOOL_NAME}.`;
}

export function renderTaskWaitResult(result: TaskWaitResult, waitedMs: number): string {
  switch (result.status) {
    case "settled":
      return renderSettledWait(result.settled, result.working, result.awaiting);
    case "timeout": {
      const sentences = [
        `Stopped waiting after ${formatDuration(waitedMs)}; ${countTasks(result, "is")}.`,
      ];
      if (result.working.length > 0) sentences.push(resultsArriveLater(result.working.length));
      if (result.awaiting.length > 0) {
        sentences.push(
          result.awaiting.length === 1
            ? "The waiting task continues once they answer; don't redo or re-ask it."
            : "The waiting tasks continue once they answer; don't redo or re-ask them.",
        );
      }
      return sentences.join(" ");
    }
    case "interrupt": {
      const opening = `A new message arrived, so the wait ended after ${formatDuration(waitedMs)}; ${countTasks(result, "was")}.`;
      if (result.working.length === 0) {
        return `${opening} Read the message and answer it; the ${TASKS_NOTE_LABEL} note shows whether ${result.awaiting.length === 1 ? "that task still waits" : "those tasks still wait"}.`;
      }
      const body = `${opening} Read the message, answer it if it asks you something, and decide whether it changes this work: ${interruptChoices(result.working.length)}`;
      if (result.awaiting.length === 0) return body;
      const waitingSubject =
        result.awaiting.length === 1
          ? "the waiting task still waits"
          : "the waiting tasks still wait";
      return `${body} The ${TASKS_NOTE_LABEL} note shows whether ${waitingSubject}.`;
    }
  }
}

function countTasks(
  result: { readonly awaiting: readonly AwaitingTask[]; readonly working: readonly string[] },
  tense: "is" | "was",
): string {
  return joinList([
    ...(result.working.length > 0 || result.awaiting.length === 0
      ? [countWorking(result.working)]
      : []),
    ...(result.awaiting.length > 0 ? [countAwaiting(result.awaiting, tense)] : []),
  ]);
}

function renderSettledWait(
  settled: Extract<TaskWaitResult, { readonly status: "settled" }>["settled"],
  working: readonly string[],
  awaiting: readonly AwaitingTask[],
): string {
  if (settled.length === 0 && working.length === 0 && awaiting.length === 0) {
    return "No tasks are working.";
  }
  const sentences: string[] = [];
  if (settled.length > 0) {
    const outcomes = settled.map((task) => `${task.id} ${task.status}`);
    const follows = settled.length === 1 ? "its result follows" : "their results follow";
    sentences.push(`${joinList(outcomes)}; ${follows}.`);
  }
  if (working.length > 0) {
    sentences.push(`${capitalize(countWorking(working))}: ${working.join(", ")}.`);
    const pending = working.length === 1 ? "its result" : "their results";
    sentences.push(
      `If your reply needs ${pending}, call ${TASK_WAIT_TOOL_NAME} again before replying.`,
    );
  }
  if (awaiting.length > 0) sentences.push(`${capitalize(countAwaiting(awaiting, "is"))}.`);
  return sentences.join(" ");
}

function countWorking(working: readonly string[]): string {
  return working.length === 1
    ? "1 task is still working"
    : `${String(working.length)} tasks are still working`;
}

function countAwaiting(awaiting: readonly AwaitingTask[], tense: "is" | "was"): string {
  const tasks = awaiting.map((task) => `${task.id} (${joinList(task.waitingOn)})`).join(", ");
  if (awaiting.length === 1) return `1 task ${tense} waiting on the person's answer: ${tasks}`;
  const verb = tense === "is" ? "are" : "were";
  return `${String(awaiting.length)} tasks ${verb} waiting on the person's answers: ${tasks}`;
}

function resultsArriveLater(workingCount: number): string {
  return workingCount === 1
    ? "Its result arrives before your turn ends; wait again only if you need it now."
    : "Their results arrive before your turn ends; wait again only if you need them now.";
}

function interruptChoices(workingCount: number): string {
  const keep = workingCount === 1 ? "keep the task" : "keep the tasks";
  return `${keep}, call an agent again with its taskId to correct it, or stop a task with ${TASK_CANCEL_TOOL_NAME}.`;
}

export interface TaskResultBlock {
  readonly body: string;
  readonly status: "completed" | "failed";
  readonly taskId: string;
  readonly tool: string;
}

export function renderTaskResults(results: readonly TaskResultBlock[]): string {
  const budget = { bytes: TASK_RESULTS_MAX_BYTES, lines: TASK_RESULTS_MAX_LINES };
  return results
    .map((result) => {
      const body = fitToBudget(escapeTaskResultBody(result.body), budget);
      const attributes = `id="${escapeAttribute(result.taskId)}" tool="${escapeAttribute(result.tool)}" status="${result.status}"`;
      return `${TASK_RESULT_TAG} ${attributes}>${body}</task_result>`;
    })
    .join("\n");
}

const TASK_RESULT_BLOCK = new RegExp(
  `${TASK_RESULT_TAG} id="([^"]*)" tool="([^"]*)" status="(completed|failed)">([\\s\\S]*?)</task_result>`,
  "g",
);

export function readTaskResults(message: string): TaskResultBlock[] {
  return [...message.matchAll(TASK_RESULT_BLOCK)].map(([, taskId, tool, status, body]) => ({
    body: body!.replaceAll("<\\/task_result", "</task_result"),
    status: status as TaskResultBlock["status"],
    taskId: taskId!,
    tool: tool!,
  }));
}

function fitToBudget(body: string, budget: { bytes: number; lines: number }): string {
  const encoder = new TextEncoder();
  const lines = body.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const cost = encoder.encode(line).byteLength + 1;
    if (budget.lines === 0 || cost > budget.bytes) {
      const head = budget.lines === 0 ? "" : cutToBytes(encoder, line, budget.bytes - 1);
      if (head !== "") kept.push(head);
      kept.push(TRUNCATED_MARKER);
      budget.lines = 0;
      budget.bytes = 0;
      break;
    }
    kept.push(line);
    budget.lines -= 1;
    budget.bytes -= cost;
  }
  return kept.join("\n");
}

function cutToBytes(encoder: TextEncoder, text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const { read } = encoder.encodeInto(text, new Uint8Array(maxBytes));
  return text.slice(0, read);
}

function escapeTaskResultBody(body: string): string {
  return body.replaceAll("</task_result", "<\\/task_result");
}

export function renderModelOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (isModelOutput(output)) {
    switch (output.type) {
      case "text":
      case "error-text":
        return String(output.value);
      case "json":
        return JSON.stringify(output.value);
      case "content":
        return renderContentParts(output.value);
    }
  }
  return JSON.stringify(output ?? null);
}

function renderContentParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part: { type?: unknown; text?: unknown; filename?: unknown; mediaType?: unknown }) => {
      if (part.type === "text") return String(part.text);
      const label = typeof part.filename === "string" ? part.filename : String(part.mediaType);
      return `[file: ${label}]`;
    })
    .join("\n");
}

function isModelOutput(value: unknown): value is {
  readonly type: "text" | "error-text" | "json" | "content";
  readonly value: unknown;
} {
  if (typeof value !== "object" || value === null) return false;
  const type = Reflect.get(value, "type");
  return (
    (type === "text" || type === "error-text" || type === "json" || type === "content") &&
    "value" in value
  );
}

export interface ListedTask {
  readonly id: string;
  readonly tool: string;
  readonly waitingOn?: readonly string[];
}

export function renderTasksNote(input: {
  readonly idle: readonly ListedTask[];
  readonly working: readonly ListedTask[];
}): string {
  const lines = [TASKS_NOTE_LABEL, "<tasks>"];
  for (const task of input.working) {
    const status =
      task.waitingOn === undefined || task.waitingOn.length === 0
        ? 'status="working"'
        : `status="waiting_on_person" waitingOn="${escapeAttribute(task.waitingOn.join(" "))}"`;
    lines.push(`<task ${listedTaskAttributes(task)} ${status}/>`);
  }
  lines.push("</tasks>");
  if (input.idle.length > 0) {
    lines.push("<idle>");
    for (const task of input.idle) lines.push(`<task ${listedTaskAttributes(task)}/>`);
    lines.push("</idle>");
  }
  return lines.join("\n");
}

function listedTaskAttributes(task: ListedTask): string {
  return `id="${escapeAttribute(task.id)}" tool="${escapeAttribute(task.tool)}"`;
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
