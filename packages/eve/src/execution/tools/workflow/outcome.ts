import { rebuildSerializableError } from "#execution/workflow-errors.js";
import type { WorkflowToolRunOutcomeMessage } from "#execution/tools/workflow/messages.js";
import type { RuntimeToolResultActionResult } from "#shared/action-types.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";

export function workflowToolRunOutcomeToToolResult(
  message: WorkflowToolRunOutcomeMessage,
): RuntimeToolResultActionResult {
  const { from, result } = message;
  if (result.status === "completed") {
    return {
      callId: from.callId,
      kind: "tool-result",
      output: result.output,
      toolName: from.toolName,
    };
  }
  return {
    callId: from.callId,
    ...(result.status === "failed" && { errorName: rebuildSerializableError(result.error).name }),
    isError: true,
    kind: "tool-result",
    output:
      result.status === "failed"
        ? workflowToolRunFailureOutput(message)
        : (result.reason ?? "The workflow tool run was cancelled."),
    toolName: from.toolName,
  };
}

export function workflowToolRunFailureOutput(message: WorkflowToolRunOutcomeMessage): JsonValue {
  if (message.result.status !== "failed")
    throw new TypeError("Expected a failed workflow outcome.");
  const parsed = parseJsonValueOrUndefined(message.result.error);
  return parsed !== undefined &&
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    typeof Reflect.get(parsed, "code") === "string"
    ? parsed
    : errorMessage(message.result.error);
}

export function workflowToolRunFailureMessage(message: WorkflowToolRunOutcomeMessage): string {
  const out = workflowToolRunFailureOutput(message);
  if (typeof out === "string") return out;
  const desc = typeof out === "object" && out !== null ? Reflect.get(out, "message") : undefined;
  return typeof desc === "string" ? desc : JSON.stringify(out);
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

function parseJsonValueOrUndefined(value: unknown): JsonValue | undefined {
  try {
    return parseJsonValue(value);
  } catch {
    return undefined;
  }
}
