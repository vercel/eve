import type { ModelMessage, TextStreamPart, ToolSet } from "ai";

import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import type { CallResolver, ResolvedCall, ToolCallLike } from "#harness/types.js";
import { CALL_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { ToolExecuteOptions } from "#tools/definition.js";

export function historyCallNames(messages: readonly ModelMessage[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call") names.set(part.toolCallId, part.toolName);
    }
  }
  return names;
}

export function runEntryCall(
  resolved: ResolvedCall<ToolCallLike>,
  options: ToolExecuteOptions,
): unknown {
  const { call, definition } = resolved;
  if (definition.execute === undefined) throw new Error(`"${call.toolName}" cannot run.`);
  return definition.execute(call.input, options);
}

type StepFields = { readonly [K in keyof Required<HarnessStepResult>]: HarnessStepResult[K] };

export function toEntryStep<T extends ModelMessage>(
  step: HarnessStepResult,
  responseMessages: readonly T[],
  resolve: CallResolver,
): readonly [HarnessStepResult, T[]] {
  const entryStep: StepFields = {
    approvalRequests: step.approvalRequests,
    policyApprovals: step.policyApprovals,
    promotedTasks: step.promotedTasks,
    callId: step.callId,
    content: (step.content ?? []).map((part) => toEntryPart(part, resolve)),
    continuations: step.continuations,
    excludedTools: step.excludedTools,
    finishReason: step.finishReason,
    providerMetadata: step.providerMetadata,
    response: step.response,
    signIns: step.signIns,
    text: step.text,
    toolCalls: (step.toolCalls ?? []).map((toolCall) => entryCallOf(toolCall, resolve)),
    toolResults: (step.toolResults ?? []).map((toolResult) => entryCallOf(toolResult, resolve)),
    usage: step.usage,
    workflow: step.workflow,
  };
  return [entryStep, [...responseMessages]];
}

const MAX_PREWARM_INPUT_BUFFER_CHARS = 512;

export function extractTopLevelStringField(prefix: string, field: string): string | undefined {
  let depth = 0;
  let expectKey = false;
  let pending = false;
  for (let i = 0; i < prefix.length; i += 1) {
    const ch = prefix[i]!;
    if (ch === '"') {
      let end = i + 1;
      while (end < prefix.length && prefix[end] !== '"') end += prefix[end] === "\\" ? 2 : 1;
      if (end >= prefix.length) return undefined;
      if (depth === 1 && (expectKey || pending)) {
        try {
          const value: unknown = JSON.parse(prefix.slice(i, end + 1));
          if (typeof value !== "string") return undefined;
          if (pending) return value;
          pending = value === field;
          expectKey = false;
        } catch {
          return undefined;
        }
      }
      i = end;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
      if (depth === 1 && ch === "{") expectKey = true;
      else pending = false;
    } else if (ch === "}" || ch === "]") {
      if ((depth -= 1) <= 0) return undefined;
      pending = false;
    } else if (depth === 1 && ch === ",") {
      expectKey = true;
      pending = false;
    } else if (depth === 1 && ch !== ":" && !/\s/u.test(ch)) {
      pending = false;
    }
  }
  return undefined;
}

export async function* toEntryStream(
  stream: AsyncIterable<TextStreamPart<ToolSet>>,
  resolve: CallResolver,
  onToolInputTarget?: (toolName: string) => void,
): AsyncIterable<TextStreamPart<ToolSet>> {
  const executeInputs = new Set<string>();
  const catalogInputBuffers = new Map<string, string>();
  for await (const part of stream) {
    if (part.type === "tool-input-start") {
      if (part.toolName === CALL_TOOL_NAME || part.toolName === SKILL_TOOL_NAME) {
        executeInputs.add(part.id);
        if (part.toolName === CALL_TOOL_NAME && onToolInputTarget !== undefined) {
          catalogInputBuffers.set(part.id, "");
        }
        continue;
      }
      if (part.providerExecuted !== true) {
        onToolInputTarget?.(part.toolName);
      }
    }
    if (part.type === "tool-input-delta" && executeInputs.has(part.id)) {
      const existing = catalogInputBuffers.get(part.id);
      if (existing !== undefined && existing.length < MAX_PREWARM_INPUT_BUFFER_CHARS) {
        const next =
          existing + part.delta.slice(0, MAX_PREWARM_INPUT_BUFFER_CHARS - existing.length);
        const targetName = extractTopLevelStringField(next, "name");
        if (targetName !== undefined) {
          catalogInputBuffers.delete(part.id);
          onToolInputTarget?.(targetName);
        } else {
          catalogInputBuffers.set(part.id, next);
        }
      }
      continue;
    }
    if (part.type === "tool-input-end" && executeInputs.delete(part.id)) {
      catalogInputBuffers.delete(part.id);
      continue;
    }
    if (part.type === "tool-call") {
      catalogInputBuffers.delete(part.toolCallId);
    }
    yield toEntryPart(part, resolve);
  }
}

function entryCallOf<T extends ToolCallLike>(toolCall: T, resolve: CallResolver): T {
  return resolve(toolCall)?.call ?? toolCall;
}

function toEntryPart<P extends { readonly type: string }>(part: P, resolve: CallResolver): P {
  switch (part.type) {
    case "tool-call":
    case "tool-result":
    case "tool-error":
      return entryCallOf(part as P & ToolCallLike, resolve);
    case "tool-approval-request": {
      const request = part as P & { readonly toolCall?: ToolCallLike };
      if (request.toolCall === undefined) return part;
      return { ...request, toolCall: entryCallOf(request.toolCall, resolve) };
    }
    default:
      return part;
  }
}
