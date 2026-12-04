import type { ToolSet, TypedToolCall } from "ai";

import { createRuntimeActionRequestFromToolCall } from "#execution/tool-port/coordination.js";
import {
  projectToolLabel,
  type RuntimeActionRequestProjection,
} from "#harness/action-presentation.js";
import type { HarnessToolLookup } from "#harness/types.js";

export { projectToolLabel, type RuntimeActionRequestProjection };

export function createPresentedRuntimeActionRequestFromToolCall(input: {
  readonly toolCall: TypedToolCall<ToolSet>;
  readonly tools: HarnessToolLookup;
}): RuntimeActionRequestProjection {
  const action = createRuntimeActionRequestFromToolCall(input);
  const definition = input.tools.get(input.toolCall.toolName);
  if (definition?.label === false) return { action, hidden: true };
  const presentationLabel = projectToolLabel(definition, "start", action.input);
  return presentationLabel === undefined ? { action } : { action, presentationLabel };
}
