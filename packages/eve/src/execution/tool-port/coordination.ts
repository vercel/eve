import type { ModelMessage } from "ai";

import type { RuntimeActionRequest, RuntimeActionResult } from "#shared/runtime-action-types.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { skillTarget } from "#shared/action-request-name.js";
import {
  projectToolSettlement,
  type ProjectToolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import type { ContextAccessor } from "#context/key.js";
import { callOutcomeOf } from "#harness/call-outcome.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { resolveToolCallInputObject } from "#shared/tool-call-input.js";
export { resolveToolCallInputObject };
type ToolResponsePart = Extract<ModelMessage, { role: "tool" }>["content"][number];
type ToolResultPart = Extract<ToolResponsePart, { type: "tool-result" }>;

export function assertUniqueCoordinationCallIds(
  requests: readonly { readonly callId: string }[],
): void {
  const seen = new Set<string>();
  for (const request of requests) {
    if (seen.has(request.callId)) {
      throw new Error(`Coordination batch contains duplicate callId "${request.callId}".`);
    }
    seen.add(request.callId);
  }
}

export async function runtimeResultCalls(
  results: readonly RuntimeActionResult[],
  tools: HarnessToolLookup | undefined,
  ctx: Pick<ContextAccessor, "get" | "set">,
  programCalls: ReadonlySet<string> = new Set(),
  scope?: ProjectToolOutputScope,
): Promise<{ readonly part: ToolResultPart; readonly result: RuntimeActionResult }[]> {
  const settled: { part: ToolResultPart; result: RuntimeActionResult }[] = [];
  for (const result of results) {
    let toolName: string;
    switch (result.kind) {
      case "load-skill-result":
        toolName = SKILL_TOOL_NAME;
        break;
      case "subagent-result":
        toolName = result.subagentName;
        break;
      case "tool-result":
        toolName = result.toolName;
        break;
      default:
        throw new Error(`Unsupported runtime action result kind "${String(result)}".`);
    }
    const raw = programCalls.has(result.callId);
    const definition = result.kind === "tool-result" ? tools?.get(toolName) : undefined;
    const error = result.isError === true ? callOutcomeOf(result).error : undefined;
    settled.push({
      part: toolResult(
        result,
        toolName,
        await projectToolSettlement({
          callId: result.callId,
          ctx,
          definition,
          ...(error !== undefined && { error }),
          isError: result.isError === true,
          output: result.output,
          raw,
          scope,
          toolName,
        }),
      ),
      result,
    });
  }
  return settled;
}

function toolResult(
  result: RuntimeActionResult,
  toolName: string,
  output: ToolResultPart["output"],
): ToolResultPart {
  return { output, toolCallId: result.callId, toolName, type: "tool-result" };
}

export interface CoordinationToolCall {
  readonly input: unknown;
  readonly toolCallId: string;
  readonly toolName: string;
}

export function createRuntimeActionRequestFromToolCall(input: {
  readonly toolCall: CoordinationToolCall;
  readonly tools: HarnessToolLookup;
}): RuntimeActionRequest {
  const definition = input.tools.get(input.toolCall.toolName);
  const toolInput = resolveToolCallInputObject(input.toolCall.input, {
    callId: input.toolCall.toolCallId,
    toolName: input.toolCall.toolName,
  });
  const skill = input.toolCall.toolName === SKILL_TOOL_NAME ? skillTarget(toolInput) : undefined;
  if (skill !== undefined) {
    return { callId: input.toolCall.toolCallId, input: toolInput, kind: "load-skill", name: skill };
  }
  const handling = definition?.behavior?.handling;
  if (
    definition !== undefined &&
    handling?.kind === "dispatch" &&
    handling.target.kind !== "workflow-tool-call"
  ) {
    const target = handling.target;
    const common = {
      callId: input.toolCall.toolCallId,
      description: definition.description,
      input: toolInput,
      name: input.toolCall.toolName,
      nodeId: target.nodeId,
    };
    return target.kind === "remote-agent-call"
      ? { ...common, kind: "remote-agent-call", remoteAgentName: target.remoteAgentName }
      : { ...common, kind: "subagent-call", subagentName: target.subagentName };
  }
  return {
    callId: input.toolCall.toolCallId,
    input: toolInput,
    kind: "tool-call",
    toolName: input.toolCall.toolName,
  };
}
