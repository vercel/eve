import type { FactOf } from "#protocol/session-events/facts.js";

export const TASK_ID_INPUT = "taskId";
export const TASK_WAIT_TOOL_NAME = "eve__task_wait";
export const TASK_CANCEL_TOOL_NAME = "eve__task_cancel";

export const TASK_WAIT_DESCRIPTION =
  "Wait silently until a running task produces a result, a new message arrives, or timeoutSeconds pass (never stops a task). Call sparingly—only when withholding a reply while waiting; otherwise reply now and results still arrive automatically.";

export const TASK_WAIT_TIMEOUT_DESCRIPTION =
  "Optional max wait in seconds (default 1800, no upper limit). Omit unless waiting >30m; don't poll with short timeouts.";

export const TASK_CANCEL_DESCRIPTION =
  "Stop a task's current work (any already-finished result still arrives). Ends agent/one-shot tasks; resumable tasks stay callable by taskId.";

export const TASK_CANCEL_TASK_ID_DESCRIPTION = 'Task id to stop, from its "Started task" receipt.';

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
