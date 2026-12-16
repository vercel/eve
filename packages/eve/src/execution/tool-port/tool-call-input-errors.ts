import type { ToolSet, TypedToolCall } from "ai";

import { AISDKError, JSONParseError } from "#compiled/@ai-sdk/provider/index.js";

import {
  createPresentedRuntimeActionRequestFromToolCall,
  type RuntimeActionRequestProjection,
} from "#execution/tool-port/action-presentation.js";
import {
  resolveToolCallInputObject,
  type CoordinationToolCall,
} from "#execution/tool-port/coordination.js";
import type { ToolCallError } from "#harness/action-result-helpers.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";

const MAX_REJECTION_MESSAGE_LENGTH = 500;
const NO_SUCH_TOOL_ERROR_MARKER = Symbol.for("vercel.ai.error.AI_NoSuchToolError");

export function isNoSuchToolError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, NO_SUCH_TOOL_ERROR_MARKER) === true
  );
}

export function isInvalidToolCall(toolCall: TypedToolCall<ToolSet>): boolean {
  return toolCall.invalid === true;
}

export function createInvalidToolCallInputError(
  { toolCallId, toolName }: Omit<ToolCallError, "error">,
  error: unknown,
): ToolCallError {
  return { error, toolCallId, toolName };
}

export function createRejectedToolCallError(toolCall: TypedToolCall<ToolSet>): ToolCallError {
  const { error } = toolCall;
  const message = isNoSuchToolError(error)
    ? `Unknown tool: ${toolCall.toolName}.`
    : rejectionReason(error);
  const rejected = new Error(message.slice(0, MAX_REJECTION_MESSAGE_LENGTH));
  if (AISDKError.isInstance(error)) rejected.name = error.name;
  return createInvalidToolCallInputError(toolCall, rejected);
}

function rejectionReason(error: unknown): string {
  let issues: unknown;
  for (const cause of walkCauseChain(error)) {
    if (cause instanceof SyntaxError || JSONParseError.isInstance(cause)) {
      return "Tool input is not valid JSON.";
    }
    if (isObject(cause)) {
      issues = cause.issues ?? (Array.isArray(cause.cause) ? cause.cause : issues);
    }
  }
  return (
    (Array.isArray(issues) && issues.flatMap(formatIssue).join("\n")) ||
    "Tool input failed validation."
  );
}

function formatIssue(issue: unknown): string[] {
  if (!isObject(issue) || typeof issue.message !== "string") return [];
  const path = Array.isArray(issue.path)
    ? issue.path.map((segment) => String(isObject(segment) ? segment.key : segment)).join(".")
    : "";
  return [path === "" ? issue.message : `${path}: ${issue.message}`];
}

export function resolveProviderToolCallRequest(
  toolCall: CoordinationToolCall,
  tools: HarnessToolLookup,
):
  | { readonly request: RuntimeActionRequestProjection; readonly toolError?: undefined }
  | { readonly request?: undefined; readonly toolError: ToolCallError } {
  try {
    return {
      request: createPresentedRuntimeActionRequestFromToolCall({ toolCall, tools }),
    };
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    return {
      toolError: createInvalidToolCallInputError(toolCall, error),
    };
  }
}

export function getInvalidToolCallInputError(input: {
  readonly toolCall: TypedToolCall<ToolSet>;
}): ToolCallError | undefined {
  const { toolCall } = input;

  if (isInvalidToolCall(toolCall)) {
    return undefined;
  }

  try {
    resolveToolCallInputObject(toolCall.input, {
      callId: toolCall.toolCallId,
      toolName: toolCall.toolName,
    });
    return undefined;
  } catch (error) {
    if (error instanceof TypeError) {
      return createInvalidToolCallInputError(toolCall, error);
    }
    throw error;
  }
}
