import {
  JSONParseError,
  NoSuchToolError,
  type ToolSet,
  type TypedToolCall,
  type TypedToolError,
} from "ai";

import {
  createPresentedRuntimeActionRequestFromToolCall,
  type RuntimeActionRequestProjection,
} from "#execution/tool-port/action-presentation.js";
import { resolveToolCallInputObject } from "#execution/tool-port/coordination.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";

const MAX_REJECTION_MESSAGE_LENGTH = 500;

export function isInvalidToolCall(toolCall: TypedToolCall<ToolSet>): boolean {
  return toolCall.invalid === true;
}

export function createInvalidToolCallInputError(input: {
  readonly error: unknown;
  readonly toolCall: TypedToolCall<ToolSet>;
}): TypedToolError<ToolSet> {
  const { toolCall } = input;

  const toolError: {
    dynamic?: true;
    error: unknown;
    input: unknown;
    providerExecuted?: true;
    providerMetadata?: TypedToolCall<ToolSet>["providerMetadata"];
    toolCallId: string;
    toolMetadata?: TypedToolCall<ToolSet>["toolMetadata"];
    toolName: string;
    type: "tool-error";
  } = {
    type: "tool-error",
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    input: toolCall.input,
    error: input.error,
  };

  if (toolCall.dynamic === true) {
    toolError.dynamic = true;
  }
  if (toolCall.providerExecuted === true) {
    toolError.providerExecuted = true;
  }
  if (toolCall.providerMetadata !== undefined) {
    toolError.providerMetadata = toolCall.providerMetadata;
  }
  if (toolCall.toolMetadata !== undefined) {
    toolError.toolMetadata = toolCall.toolMetadata;
  }

  return toolError as TypedToolError<ToolSet>;
}

export function createRejectedToolCallError(
  toolCall: TypedToolCall<ToolSet>,
): TypedToolError<ToolSet> {
  const { error } = toolCall;
  const message = NoSuchToolError.isInstance(error)
    ? `Unknown tool: ${toolCall.toolName}.`
    : rejectionReason(error);
  const rejected = new Error(message.slice(0, MAX_REJECTION_MESSAGE_LENGTH));
  return createInvalidToolCallInputError({ error: rejected, toolCall });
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
  const messages = Array.isArray(issues) ? issues.flatMap(formatIssue) : [];
  return messages.length === 0 ? "Tool input failed validation." : messages.join("\n");
}

function formatIssue(issue: unknown): string[] {
  if (!isObject(issue) || typeof issue.message !== "string") return [];
  const path = Array.isArray(issue.path)
    ? issue.path.map((segment) => String(isObject(segment) ? segment.key : segment)).join(".")
    : "";
  return [path === "" ? issue.message : `${path}: ${issue.message}`];
}

export function resolveProviderToolCallRequest(
  toolCall: {
    readonly input?: unknown;
    readonly toolCallId: string;
    readonly toolName: string;
  },
  tools: HarnessToolLookup,
):
  | { readonly request: RuntimeActionRequestProjection; readonly toolError?: undefined }
  | { readonly request?: undefined; readonly toolError: TypedToolError<ToolSet> } {
  try {
    return {
      request: createPresentedRuntimeActionRequestFromToolCall({
        toolCall: {
          ...toolCall,
          providerExecuted: true,
          type: "tool-call",
        } as TypedToolCall<ToolSet>,
        tools,
      }),
    };
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    return {
      toolError: createInvalidToolCallInputError({
        error,
        toolCall: {
          input: toolCall.input,
          providerExecuted: true,
          toolCallId: toolCall.toolCallId,
          toolName: toolCall.toolName,
          type: "tool-call",
        } as TypedToolCall<ToolSet>,
      }),
    };
  }
}

export function getInvalidToolCallInputError(input: {
  readonly toolCall: TypedToolCall<ToolSet>;
}): TypedToolError<ToolSet> | undefined {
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
      return createInvalidToolCallInputError({ error, toolCall });
    }
    throw error;
  }
}
