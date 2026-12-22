import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#execution/tool-port/tool-call-input-errors.js";
import type { ModelMessage, ToolSet, TypedToolCall, TypedToolResult } from "ai";

import {
  isProgramTool,
  isWorkflowTool,
  type HarnessToolDefinition,
} from "#harness/execute-tool.js";
import { historyCallNames } from "#harness/execute-call.js";
import type { InlineCallResults } from "#execution/tool-port/call-executor.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { isRunnableTool } from "#harness/tools.js";
import type { HarnessToolLookup } from "#harness/types.js";

type StepResponseMessage = HarnessStepResult["response"]["messages"][number];
type ToolResponsePart = Extract<ModelMessage, { role: "tool" }>["content"][number];
type ToolResultPart = Extract<ToolResponsePart, { type: "tool-result" }>;

export function withCallResults(input: {
  readonly stepResult: HarnessStepResult;
  readonly responseMessages: readonly StepResponseMessage[];
  readonly calls: InlineCallResults;
  readonly answers: readonly ToolResultPart[];
}): HarnessStepResult {
  const { calls, stepResult } = input;
  return {
    ...stepResult,
    approvalRequests: calls.approvals,
    continuations: calls.continuations,
    policyApprovals: calls.policyApprovals,
    promotedTasks: calls.promotedTasks,
    response: {
      ...stepResult.response,
      messages: appendMissingToolResultMessages({
        append: [...calls.parts, ...input.answers],
        responseMessages: input.responseMessages,
      }),
    },
    signIns: calls.signIns,
    toolResults: [
      ...((stepResult.toolResults ?? []) as TypedToolResult<ToolSet>[]),
      ...calls.toolResults,
    ],
    workflow: calls.workflow,
  };
}

function collectCallIds(
  messages: readonly ModelMessage[],
  type: "tool-call" | "tool-result",
): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (typeof p === "object" && p !== null && p.type === type) ids.add(p.toolCallId);
    }
  }
  return ids;
}

export function hasUnansweredToolCall(messages: readonly ModelMessage[]): boolean {
  const results = collectCallIds(messages, "tool-result");
  for (const id of collectCallIds(messages, "tool-call")) if (!results.has(id)) return true;
  return false;
}

export function appendMissingToolResultMessages(input: {
  readonly append: readonly ToolResultPart[];
  readonly responseMessages: readonly StepResponseMessage[];
}): StepResponseMessage[] {
  const existingCallIds = extractToolResultCallIds(input.responseMessages);
  const callNames = historyCallNames(input.responseMessages);
  const append = input.append
    .filter((part) => !existingCallIds.has(part.toolCallId))
    .map((part) => ({ ...part, toolName: callNames.get(part.toolCallId) ?? part.toolName }));
  if (append.length === 0) return [...input.responseMessages];

  const last = input.responseMessages.at(-1);
  const answered = last?.role === "tool" ? last : undefined;
  const order = new Map<string, number>();
  for (const message of input.responseMessages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && !order.has(part.toolCallId)) {
        order.set(part.toolCallId, order.size);
      }
    }
  }
  const position = (part: ToolResponsePart) =>
    (part.type === "tool-result" ? order.get(part.toolCallId) : undefined) ?? order.size;
  const content = [...(answered?.content ?? []), ...append].sort(
    (a, b) => position(a) - position(b),
  );
  return [
    ...(answered === undefined ? input.responseMessages : input.responseMessages.slice(0, -1)),
    { role: "tool", content },
  ];
}

export function extractToolResultCallIds(messages: readonly ModelMessage[]): ReadonlySet<string> {
  return collectCallIds(messages, "tool-result");
}

function isLocalOrWorkflowTool(definition: HarnessToolDefinition | undefined): boolean {
  return isRunnableTool(definition) || isWorkflowTool(definition) || isProgramTool(definition);
}

export function answerSkippedToolCalls(
  step: HarnessStepResult,
  tools: HarnessToolLookup,
  excludedCallIds: ReadonlySet<string>,
): ToolResultPart[] {
  const { finishReason } = step;
  if (finishReason === "stop" || finishReason === "tool-calls") return [];
  const value = `The tool did not run because the model response ended early (finish reason: ${finishReason}). Call the tool again if you still need its result.`;
  return ((step.toolCalls ?? []) as TypedToolCall<ToolSet>[])
    .filter(
      (toolCall) =>
        isLocalOrWorkflowTool(tools.get(toolCall.toolName)) &&
        toolCall.providerExecuted !== true &&
        !isInvalidToolCall(toolCall) &&
        getInvalidToolCallInputError({ toolCall }) === undefined &&
        !excludedCallIds.has(toolCall.toolCallId),
    )
    .map((toolCall) => ({
      output: { type: "error-text", value },
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      type: "tool-result",
    }));
}
