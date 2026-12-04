import type { ToolSet, TypedToolCall, TypedToolError } from "ai";

import {
  createPresentedRuntimeActionRequestFromToolCall,
  type RuntimeActionRequestProjection,
} from "#execution/tool-port/action-presentation.js";
import {
  createInvalidToolCallInputError,
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#harness/step/response.js";
import type { HarnessToolLookup } from "#harness/types.js";

export { createInvalidToolCallInputError, getInvalidToolCallInputError, isInvalidToolCall };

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
