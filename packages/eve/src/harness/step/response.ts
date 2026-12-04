import {
  getInvalidToolCallInputError,
  isInvalidToolCall,
} from "#harness/tool-call-input-errors.js";
import type {
  ModelMessage,
  StepResult as AiStepResult,
  ToolSet,
  TypedToolCall,
  TypedToolResult,
} from "ai";

import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import { isWorkflowTool } from "#execution/tasks/model-step.js";
import { historyCallNames } from "#harness/execute-call.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { isProgramTool } from "#harness/program-calls.js";
import type { InlineCallResults, ToolSignIn } from "#harness/call-executor.js";
import type { Clearance } from "#harness/clearance.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { ApprovalAsk } from "#harness/session-machine/view.js";
import { isRunnableTool } from "#harness/tools.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import type { normalizeProviderToolHistory } from "#shared/provider-tool-history.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

export type HarnessStepResult = Pick<
  AiStepResult<ToolSet>,
  | "content"
  | "finishReason"
  | "providerMetadata"
  | "response"
  | "text"
  | "toolCalls"
  | "toolResults"
  | "usage"
> & {
  readonly callId?: string;
  readonly invalidInputToolCallIds?: ReadonlySet<string>;
  readonly approvalRequests?: readonly ApprovalAsk[];
  readonly policyApprovals?: Readonly<Record<string, Clearance>>;
  readonly promotedTasks?: readonly PromotedTaskCall[];
  readonly signIns?: readonly ToolSignIn[];
};

export type EndsTurnTools = ReadonlyMap<string, NonNullable<HarnessToolDefinition["endsTurn"]>>;

export interface ModelResponse {
  readonly catalog: StepCatalog;
  readonly durableModelPromptMessageCount?: number;
  readonly endsTurnTools: EndsTurnTools;
  readonly profile: Parameters<typeof normalizeProviderToolHistory>[0]["profile"];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens?: number;
  readonly result: HarnessStepResult;
}

export function endsTurnTools(catalog: StepCatalog, applies: boolean): EndsTurnTools {
  if (!applies) return new Map();
  return new Map(
    [...catalog.entries].flatMap(([name, definition]) =>
      definition.endsTurn === undefined || definition.endsTurn === false
        ? []
        : [[name, definition.endsTurn] as const],
    ),
  );
}

export function frameworkToolNames(catalog: StepCatalog): ReadonlySet<string> {
  return new Set(
    [
      ...catalog.advertised.values(),
      ...catalog.entries.values(),
      catalog.get(SKILL_ENTRY_NAME),
    ].flatMap((definition) => (definition?.frameworkTool === true ? [definition.name] : [])),
  );
}

type StepResponseMessage = HarnessStepResult["response"]["messages"][number];
type ToolResponsePart = Extract<ModelMessage, { role: "tool" }>["content"][number];
type ToolResultPart = Extract<ToolResponsePart, { type: "tool-result" }>;

export function withCallResults(input: {
  readonly stepResult: HarnessStepResult;
  readonly responseMessages: readonly StepResponseMessage[];
  readonly calls: InlineCallResults;
  readonly answers: readonly ToolResultPart[];
  readonly invalidInputToolCallIds?: ReadonlySet<string>;
}): HarnessStepResult {
  const { calls, stepResult } = input;
  return {
    approvalRequests: calls.approvals,
    policyApprovals: calls.policyApprovals,
    promotedTasks: calls.promotedTasks,
    content: stepResult.content,
    finishReason: stepResult.finishReason,
    ...(input.invalidInputToolCallIds === undefined
      ? {}
      : { invalidInputToolCallIds: input.invalidInputToolCallIds }),
    providerMetadata: stepResult.providerMetadata,
    response: {
      ...stepResult.response,
      messages: appendMissingToolResultMessages({
        append: [...calls.parts, ...input.answers],
        responseMessages: input.responseMessages,
      }),
    },
    signIns: calls.signIns,
    text: stepResult.text,
    toolCalls: stepResult.toolCalls,
    toolResults: [
      ...((stepResult.toolResults ?? []) as TypedToolResult<ToolSet>[]),
      ...calls.toolResults,
    ],
    usage: stepResult.usage,
  };
}

export function hasUnansweredToolCall(messages: readonly ModelMessage[]): boolean {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (typeof part !== "object" || part === null) continue;
      if (part.type === "tool-call") callIds.add(part.toolCallId);
      if (part.type === "tool-result") resultIds.add(part.toolCallId);
    }
  }

  for (const callId of callIds) {
    if (!resultIds.has(callId)) return true;
  }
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
  const callIds = new Set<string>();

  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }

    for (const part of message.content) {
      if (typeof part === "object" && part !== null && part.type === "tool-result") {
        callIds.add(part.toolCallId);
      }
    }
  }

  return callIds;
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
