import { createRuntimeToolResultFromValue } from "#harness/action-result-helpers.js";
import type { CallReceipt } from "#harness/session-machine/transitions.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { ResponseValue } from "#protocol/session-events/families/response.js";

const IGNORED_INPUT_REASON = "Ignored because the user continued without responding.";
export const INTERACTION_EXPIRED_REASON = "Interaction timed out";
export const TOOL_EXECUTION_DENIED_MESSAGE = "Tool execution was denied.";
export const PERSON_DENIED_MESSAGE =
  "The person asked to approve this call declined it, so it did not run.";
const TOOL_EXECUTION_INVALID_APPROVAL_MESSAGE = "Invalid approval response.";

export type ApprovalTerminalStatus = "approved" | "denied" | "expired" | "ignored" | "invalid";

export function approvalDenial(
  interactionId: string,
  status: ApprovalTerminalStatus,
  message = TOOL_EXECUTION_DENIED_MESSAGE,
) {
  return {
    approval: { interactionId, status },
    code: "TOOL_EXECUTION_DENIED",
    message,
    tool: { result: "not_run" },
  };
}

export function resolveApprovalOutcome(response: ResponseValue | undefined): {
  readonly approved: boolean;
  readonly reason: string | undefined;
  readonly status: ApprovalTerminalStatus;
} {
  if (response === undefined) {
    return {
      approved: false,
      reason: IGNORED_INPUT_REASON,
      status: "ignored",
    };
  }

  if (response.optionId === "approve") {
    return {
      approved: true,
      reason: undefined,
      status: "approved",
    };
  }

  if (response.optionId === "cancel" || response.optionId === "deny") {
    const note = response.text?.trim();
    return {
      approved: false,
      reason: note
        ? `${PERSON_DENIED_MESSAGE} The person who denied it wrote: ${JSON.stringify(note)}`
        : PERSON_DENIED_MESSAGE,
      status: "denied",
    };
  }

  return {
    approved: false,
    reason: TOOL_EXECUTION_INVALID_APPROVAL_MESSAGE,
    status: "invalid",
  };
}

export function unavailableToolMessage(toolName: string, searchable: boolean): string {
  const next = searchable
    ? `find an available tool with ${SEARCH_TOOL_NAME} and make a new call`
    : "make a new call with an available tool";
  return `The tool "${toolName}" is no longer available, so the call didn't run. If the task still needs it, ${next}.`;
}

export function changedSinceOffered(
  call: { readonly version?: string },
  definition: { readonly version?: string } | undefined,
): boolean {
  return definition !== undefined && call.version !== definition.version;
}

export function changedToolMessage(toolName: string): string {
  return `The tool "${toolName}" changed since it was offered, so the call didn't run. If the task still needs it, request it again.`;
}

export function failedCall(call: {
  readonly callId: string;
  readonly message: string | Error;
  readonly toolName: string;
}): Required<Pick<CallReceipt, "part" | "result">> {
  const { callId, message, toolName } = call;
  return {
    part: {
      output: { type: "error-text", value: message instanceof Error ? message.message : message },
      toolCallId: callId,
      toolName,
      type: "tool-result",
    },
    result: createRuntimeToolResultFromValue({ callId, isError: true, output: message, toolName }),
  };
}
