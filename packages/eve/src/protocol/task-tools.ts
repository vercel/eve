import type { ModelMessage } from "ai";

import type { FactOf } from "#protocol/session-events/facts.js";

export const TASK_WAIT_TOOL_NAME = "eve__task_wait";
export const TASK_CANCEL_TOOL_NAME = "eve__task_cancel";

export const TASK_TOOL_NAMES: readonly string[] = [TASK_WAIT_TOOL_NAME, TASK_CANCEL_TOOL_NAME];

export function isTaskControlTool(toolName: string): boolean {
  return TASK_TOOL_NAMES.includes(toolName);
}

export const TOO_MANY_TASKS_CODE = "TOO_MANY_TASKS";
export const UNKNOWN_TASK_CODE = "UNKNOWN_TASK";

export function isTaskAdmissionRefused(call: {
  readonly outcome?: string;
  readonly cause?: FactOf<"call.settled">["data"]["cause"];
}): boolean {
  const { outcome, cause } = call;
  return (
    outcome === "rejected" &&
    cause !== undefined &&
    "policy" in cause &&
    (cause.policy === "task-limit" || cause.policy === "task-unavailable")
  );
}

export const TASK_WAIT_DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;

export type TaskToolCall =
  | {
      readonly callId: string;
      readonly kind: typeof TASK_WAIT_TOOL_NAME;
      readonly timeoutMs: number;
    }
  | {
      readonly callId: string;
      readonly kind: typeof TASK_CANCEL_TOOL_NAME;
      readonly taskId: string;
    };

export function pendingTaskToolCalls(messages: readonly ModelMessage[]): TaskToolCall[] {
  const answered = new Set<string>();
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") answered.add(part.toolCallId);
    }
  }
  const calls: TaskToolCall[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || answered.has(part.toolCallId)) continue;
      const input = typeof part.input === "object" && part.input !== null ? part.input : {};
      if (part.toolName === TASK_CANCEL_TOOL_NAME) {
        const taskId = String(Reflect.get(input, "taskId"));
        calls.push({ callId: part.toolCallId, kind: TASK_CANCEL_TOOL_NAME, taskId });
      } else if (part.toolName === TASK_WAIT_TOOL_NAME) {
        const timeoutSeconds: unknown = Reflect.get(input, "timeoutSeconds");
        calls.push({
          callId: part.toolCallId,
          kind: TASK_WAIT_TOOL_NAME,
          timeoutMs:
            typeof timeoutSeconds === "number"
              ? timeoutSeconds * 1_000
              : TASK_WAIT_DEFAULT_TIMEOUT_MS,
        });
      }
    }
  }
  return calls;
}
