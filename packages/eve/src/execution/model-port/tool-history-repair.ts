import type { ModelMessage, ToolCallPart } from "ai";

import { extractToolResultCallIds } from "#execution/model-port/call/response.js";
import type { ToolResultPart } from "#harness/session-machine/suspended-steps.js";
import { awaitedProviderToolCallIds } from "#shared/provider-tool-history.js";

const UNKNOWN_OUTCOME =
  "The previous attempt ended without a recorded result; execution outcome is unknown; verify external state before repeating side effects.";

export function repairToolHistory(input: {
  readonly messages: readonly ModelMessage[];
  readonly insertionIndex?: number;
  readonly endsRequest?: boolean;
}): { messages: ModelMessage[]; insertionIndex: number | undefined } {
  let messages = [...closeProviderCalls(input.messages, input.endsRequest === true)];
  let insertionIndex = input.insertionIndex;
  const protectedIds = collectProtectedCallIds(messages);

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const localCalls = message.content.filter(
      (part): part is ToolCallPart => part.type === "tool-call" && part.providerExecuted !== true,
    );
    for (const call of localCalls) {
      if (
        protectedIds.has(call.toolCallId) ||
        isAnsweredBeforeBoundary(messages, index, call.toolCallId) ||
        hasEarlierResult(messages, index, call.toolCallId)
      ) {
        continue;
      }
      const misplaced = findMisplacedResult(messages, index, call.toolCallId);
      if (misplaced === "ambiguous") continue;

      let part: ToolResultPart;
      if (misplaced !== undefined) {
        const removed = removeResultPart(
          messages,
          misplaced.messageIndex,
          misplaced.partIndex,
          insertionIndex,
        );
        messages = removed.messages;
        insertionIndex = removed.insertionIndex;
        part = misplaced.part;
      } else {
        part = {
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: { type: "error-text", value: UNKNOWN_OUTCOME },
        };
      }

      const inserted = insertToolResult(messages, index, part, insertionIndex);
      messages = inserted.messages;
      insertionIndex = inserted.insertionIndex;
    }
  }
  return { messages, insertionIndex };
}

function collectProtectedCallIds(messages: readonly ModelMessage[]): Set<string> {
  const protectedIds = new Set<string>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-approval-request") protectedIds.add(part.toolCallId);
      if (part.type !== "tool-call") continue;
      if (seen.has(part.toolCallId) || part.providerExecuted === true) {
        protectedIds.add(part.toolCallId);
      }
      seen.add(part.toolCallId);
    }
  }
  return protectedIds;
}

function isAnsweredBeforeBoundary(
  messages: readonly ModelMessage[],
  callIndex: number,
  toolCallId: string,
): boolean {
  for (let i = callIndex + 1; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === "user" || message.role === "system") return false;
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    if (
      message.content.some((part) => part.type === "tool-result" && part.toolCallId === toolCallId)
    ) {
      return true;
    }
  }
  return false;
}

function hasEarlierResult(
  messages: readonly ModelMessage[],
  callIndex: number,
  toolCallId: string,
): boolean {
  for (let i = 0; i < callIndex; i += 1) {
    const message = messages[i]!;
    if (
      (message.role !== "tool" && message.role !== "assistant") ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    if (
      message.content.some((part) => part.type === "tool-result" && part.toolCallId === toolCallId)
    ) {
      return true;
    }
  }
  return false;
}

function findMisplacedResult(
  messages: readonly ModelMessage[],
  callIndex: number,
  toolCallId: string,
):
  | { readonly messageIndex: number; readonly partIndex: number; readonly part: ToolResultPart }
  | "ambiguous"
  | undefined {
  let found:
    | { readonly messageIndex: number; readonly partIndex: number; readonly part: ToolResultPart }
    | undefined;
  for (let messageIndex = callIndex; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!;
    if (
      (message.role !== "tool" && message.role !== "assistant") ||
      !Array.isArray(message.content)
    ) {
      continue;
    }
    for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
      const part = message.content[partIndex]!;
      if (part.type !== "tool-result" || part.toolCallId !== toolCallId) continue;
      if (found !== undefined) return "ambiguous";
      found = { messageIndex, partIndex, part };
    }
  }
  return found;
}

function removeResultPart(
  messages: readonly ModelMessage[],
  messageIndex: number,
  partIndex: number,
  insertionIndex: number | undefined,
): { messages: ModelMessage[]; insertionIndex: number | undefined } {
  const next = [...messages];
  const message = next[messageIndex]!;
  if (!Array.isArray(message.content)) return { messages: next, insertionIndex };
  const content = message.content.filter((_, index) => index !== partIndex);
  if (content.length === 0) {
    next.splice(messageIndex, 1);
    return {
      messages: next,
      insertionIndex:
        insertionIndex !== undefined && messageIndex < insertionIndex
          ? insertionIndex - 1
          : insertionIndex,
    };
  }
  next[messageIndex] = { ...message, content } as ModelMessage;
  return { messages: next, insertionIndex };
}

function insertToolResult(
  messages: readonly ModelMessage[],
  callIndex: number,
  part: ToolResultPart,
  insertionIndex: number | undefined,
): { messages: ModelMessage[]; insertionIndex: number | undefined } {
  const next = [...messages];
  let end = callIndex + 1;
  while (next[end]?.role === "assistant") end += 1;
  const following = next[end];
  if (following?.role === "tool") {
    next[end] = { ...following, content: [...following.content, part] };
    return { messages: next, insertionIndex };
  }
  next.splice(end, 0, { role: "tool", content: [part] });
  return {
    messages: next,
    insertionIndex:
      insertionIndex !== undefined && end <= insertionIndex ? insertionIndex + 1 : insertionIndex,
  };
}

function closeProviderCalls(messages: readonly ModelMessage[], endsRequest: boolean) {
  const answered = extractToolResultCallIds(messages);
  const awaited = endsRequest ? awaitedProviderToolCallIds(messages) : new Set<string>();
  const asked = new Set(
    messages.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.type === "tool-approval-request" ? [part.toolCallId] : [],
          )
        : [],
    ),
  );
  let tail = messages.length;
  while (endsRequest && tail > 0 && messages[tail - 1]?.role === "assistant") tail -= 1;
  if (messages.slice(tail).some(hasLocalCall)) tail = messages.length;
  return messages.map((message, index): ModelMessage => {
    if (index >= tail || message.role !== "assistant" || !Array.isArray(message.content))
      return message;
    const parts = message.content;
    const dangling = (part: (typeof parts)[number]) =>
      part.type === "tool-call" &&
      part.providerExecuted === true &&
      !answered.has(part.toolCallId) &&
      !awaited.has(part.toolCallId) &&
      !asked.has(part.toolCallId) &&
      !answered.has(anthropicCaller(part.providerOptions) ?? "");
    if (!parts.some(dangling)) return message;
    return {
      ...message,
      content: parts.map((part) =>
        part.type === "tool-call" && dangling(part) ? { ...part, providerExecuted: false } : part,
      ),
    };
  });
}

function hasLocalCall(message: ModelMessage): boolean {
  return (
    Array.isArray(message.content) &&
    message.content.some((part) => part.type === "tool-call" && part.providerExecuted !== true)
  );
}

function anthropicCaller(options: ToolCallPart["providerOptions"]): string | undefined {
  const caller = (options?.anthropic as { caller?: { toolId?: unknown } } | undefined)?.caller;
  return typeof caller?.toolId === "string" ? caller.toolId : undefined;
}
