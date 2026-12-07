import type { JSONValue, ModelMessage } from "ai";

import { observeToolOutput } from "#tool-stubs/execute.js";

import type {
  RuntimeActionRequest,
  RuntimeActionResult,
  RuntimeToolCallActionRequest,
} from "#shared/action-types.js";
import { SKILL_ENTRY_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { skillTarget } from "#shared/action-request-name.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { readHitlState } from "#harness/hitl/index.js";
import {
  findBlockingWorkflowToolRun,
  removeBlockingWorkflowToolRuns,
} from "#execution/tools/workflow/runs.js";
import {
  normalizeToolModelOutput,
  toolModelOutputContext,
} from "#execution/tool-port/tool-model-output.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { startsTasks } from "#execution/tasks/tool-entry-point.js";
import type { HarnessSession, HarnessToolLookup } from "#harness/types.js";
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

export function forgetFinishedRuns(
  session: HarnessSession,
  results: readonly RuntimeActionResult[],
  turnId: string,
): { readonly requestIds: readonly string[]; readonly session: HarnessSession } {
  let next = session;
  const requestIds: string[] = [];
  for (const result of results) {
    if (result.kind !== "tool-result") continue;
    const record = findBlockingWorkflowToolRun(next.state, result.callId, turnId);
    if (record === undefined) continue;
    for (const [requestId, route] of readHitlState(next.state).relays) {
      if (route.runId === record.address.runId) requestIds.push(requestId);
    }
    next = removeBlockingWorkflowToolRuns(next, turnId, record.callId);
  }
  return { requestIds, session: next };
}

export async function runtimeResultCalls(
  results: readonly RuntimeActionResult[],
  tools: HarnessToolLookup | undefined,
  programCalls: ReadonlySet<string> = new Set(),
): Promise<{ readonly part: ToolResultPart; readonly result: RuntimeActionResult }[]> {
  const settled: { part: ToolResultPart; result: RuntimeActionResult }[] = [];
  for (const result of results) {
    switch (result.kind) {
      case "load-skill-result":
        settled.push({
          part: toolResult(result, SKILL_TOOL_NAME, toToolResultOutput(result)),
          result,
        });
        continue;
      case "subagent-result":
        settled.push({
          part: toolResult(result, result.subagentName, toToolResultOutput(result)),
          result,
        });
        continue;
      case "tool-result":
        settled.push({
          part: toolResult(
            result,
            result.toolName,
            programCalls.has(result.callId)
              ? toToolResultOutput(result)
              : await projectToolResultOutput(result, tools?.get(result.toolName)),
          ),
          result,
        });
        continue;
    }
    throw new Error(`Unsupported runtime action result kind "${String(result)}".`);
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

const RUNTIME_WORKFLOW_TOOL_ACTION = Symbol.for("eve:runtime-workflow-tool-action");

export function markRuntimeWorkflowToolAction(
  action: RuntimeToolCallActionRequest,
): RuntimeToolCallActionRequest {
  Object.defineProperty(action, RUNTIME_WORKFLOW_TOOL_ACTION, { value: true });
  return action;
}

export function isRuntimeWorkflowToolAction(action: RuntimeActionRequest): boolean {
  return (
    action.kind === "workflow-tool-call" ||
    (action.kind === "tool-call" && Reflect.get(action, RUNTIME_WORKFLOW_TOOL_ACTION) === true)
  );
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
  const skill = input.toolCall.toolName === SKILL_ENTRY_NAME ? skillTarget(toolInput) : undefined;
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
  const action: RuntimeActionRequest = {
    callId: input.toolCall.toolCallId,
    input: toolInput,
    kind: "tool-call",
    toolName: input.toolCall.toolName,
  };
  return definition?.workflowId === undefined ? action : markRuntimeWorkflowToolAction(action);
}

export function resolveToolCallInputObject(
  value: unknown,
  context: { readonly callId: string; readonly toolName: string },
): JsonObject {
  if (value === undefined || value === null) {
    return {};
  }

  if (typeof value === "string" && value.trim() === "") {
    return {};
  }

  try {
    return parseJsonObject(typeof value === "string" ? JSON.parse(value) : value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new TypeError(
      `Failed to parse tool-call arguments for "${context.toolName}" (${context.callId}): ${detail}`,
      { cause: error },
    );
  }
}

async function projectToolResultOutput(
  result: Extract<RuntimeActionResult, { kind: "tool-result" }>,
  definition: HarnessToolDefinition | undefined,
): Promise<ToolResultPart["output"]> {
  if (
    result.isError === true ||
    definition?.toModelOutput === undefined ||
    startsTasks(definition)
  ) {
    return toToolResultOutput(result);
  }
  return await observeToolOutput(result.toolName, [{ callId: result.callId }], async () =>
    normalizeToolModelOutput({
      output: await definition.toModelOutput!(
        result.output,
        toolModelOutputContext(result.toolName, result.callId),
      ),
      toolCallId: result.callId,
      toolName: result.toolName,
    }),
  );
}

function toToolResultOutput(result: RuntimeActionResult): ToolResultPart["output"] {
  if (typeof result.output === "string")
    return { type: result.isError === true ? "error-text" : "text", value: result.output };
  return {
    type: result.isError === true ? "error-json" : "json",
    value: structuredClone(result.output) as JSONValue,
  };
}
