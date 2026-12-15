import type { ModelMessage, ToolModelMessage } from "ai";

import type { EveModelMessage } from "#shared/eve-message.js";

export function normalizeProviderToolHistory(input: {
  readonly messages: readonly ModelMessage[];
  readonly providerExecutedOutcomeIds: ReadonlySet<string>;
  readonly profile?: { readonly gateway: boolean; readonly provider: string };
}): { readonly messages: ModelMessage[]; readonly outcomeEndsResponse: boolean } {
  const toolCallIdsToNormalize = findProviderToolCallsToNormalize(input);
  if (input.providerExecutedOutcomeIds.size === 0) {
    return { messages: [...input.messages], outcomeEndsResponse: false };
  }

  const normalized: ModelMessage[] = [];
  let lastOutcomePosition = -1;
  let lastTextPosition = -1;
  let position = 0;

  for (const message of input.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      normalized.push(message);
      if (
        message.role === "assistant" &&
        typeof message.content === "string" &&
        message.content.trim().length > 0
      ) {
        lastTextPosition = position;
      }
      position += 1;
      continue;
    }

    let assistantContent: typeof message.content = [];
    let toolContent: ToolModelMessage["content"] = [];
    let afterProviderResult = false;
    let splitAfterProviderResult = input.profile?.gateway !== false;
    const localCallParts: typeof message.content = [];
    const splits = message.content.some(
      (part) => part.type === "tool-result" && toolCallIdsToNormalize.has(part.toolCallId),
    );

    const flushAssistant = (): void => {
      if (assistantContent.length === 0) return;
      normalized.push({ ...message, content: assistantContent });
      assistantContent = [];
    };
    const flushTool = (): void => {
      if (toolContent.length === 0) return;
      normalized.push({ role: "tool", content: toolContent });
      toolContent = [];
    };

    for (const part of message.content) {
      const isLocalCall =
        part.type === "tool-call" &&
        part.providerExecuted !== true &&
        !input.providerExecutedOutcomeIds.has(part.toolCallId);
      if (part.type === "tool-result" && toolCallIdsToNormalize.has(part.toolCallId)) {
        flushAssistant();
        toolContent.push(part);
      } else if (splits && isLocalCall) {
        localCallParts.push(part);
      } else {
        flushTool();
        if (splitAfterProviderResult && afterProviderResult && part.type !== "tool-result") {
          flushAssistant();
        }
        afterProviderResult = part.type === "tool-result";
        if (isLocalCall) splitAfterProviderResult = false;
        assistantContent.push(
          part.type === "tool-call" && toolCallIdsToNormalize.has(part.toolCallId)
            ? { ...part, providerExecuted: false }
            : part,
        );
      }

      if (part.type === "tool-result" && input.providerExecutedOutcomeIds.has(part.toolCallId)) {
        lastOutcomePosition = position;
      } else if (part.type === "text" && part.text.trim().length > 0) {
        lastTextPosition = position;
      }
      position += 1;
    }

    flushTool();
    assistantContent.push(...localCallParts);
    flushAssistant();
  }

  return {
    messages: normalized,
    outcomeEndsResponse: lastOutcomePosition >= 0 && lastOutcomePosition > lastTextPosition,
  };
}

type AnyHistoryMessage = ModelMessage | EveModelMessage;

export function awaitsProviderToolResult(messages: readonly AnyHistoryMessage[]): boolean {
  return awaitedProviderToolCallIds(messages).size > 0;
}

export function awaitedProviderToolCallIndex(
  messages: readonly AnyHistoryMessage[],
): number | undefined {
  if (awaitedProviderToolCallIds(messages).size === 0) return undefined;
  let index = messages.length;
  while (index > 0 && messages[index - 1]!.role === "tool") index -= 1;
  return index - 1;
}

export function awaitedProviderToolCallIds(
  messages: readonly AnyHistoryMessage[],
): ReadonlySet<string> {
  let index = messages.length;
  while (index > 0 && messages[index - 1]!.role === "tool") index -= 1;
  let assistantStart = index;
  while (assistantStart > 0 && messages[assistantStart - 1]!.role === "assistant") {
    assistantStart -= 1;
  }
  if (index === messages.length || assistantStart === index) {
    return new Set();
  }
  const assistantParts = messages.slice(assistantStart, index).flatMap(anyContentParts);
  const answered = new Set<string>();
  for (const part of messages.slice(assistantStart).flatMap(anyContentParts)) {
    const id = partCallId(part);
    if (part.type === "tool-result" && id !== undefined) answered.add(id);
  }
  return new Set(
    assistantParts.flatMap((part) => {
      const id = partCallId(part);
      return part.type === "tool-call" &&
        part.providerExecuted === true &&
        id !== undefined &&
        !answered.has(id)
        ? [id]
        : [];
    }),
  );
}

interface AnyContentPart {
  readonly type: string;
  readonly callId?: string;
  readonly toolCallId?: string;
  readonly providerExecuted?: boolean;
  readonly payload?: unknown;
}

function unwrapOpaquePart(part: AnyContentPart): AnyContentPart {
  if (
    part.type === "provider-opaque" &&
    typeof part.payload === "object" &&
    part.payload !== null &&
    typeof (part.payload as { readonly type?: unknown }).type === "string"
  ) {
    return part.payload as AnyContentPart;
  }
  return part;
}

function anyContentParts(message: AnyHistoryMessage): readonly AnyContentPart[] {
  return Array.isArray(message.content)
    ? (message.content as readonly AnyContentPart[]).map(unwrapOpaquePart)
    : [];
}

function partCallId(part: AnyContentPart): string | undefined {
  return part.callId ?? part.toolCallId;
}

function findProviderToolCallsToNormalize(input: {
  readonly messages: readonly ModelMessage[];
  readonly providerExecutedOutcomeIds: ReadonlySet<string>;
  readonly profile?: { readonly provider: string };
}): ReadonlySet<string> {
  const result = new Set<string>();
  const normalizeMixed = input.profile?.provider !== "anthropic";

  for (const message of input.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

    const hasLocalToolCall =
      normalizeMixed &&
      message.content.some(
        (part) =>
          part.type === "tool-call" &&
          part.providerExecuted !== true &&
          !input.providerExecutedOutcomeIds.has(part.toolCallId),
      );

    for (const part of message.content) {
      if (
        part.type === "tool-call" &&
        input.providerExecutedOutcomeIds.has(part.toolCallId) &&
        (part.providerExecuted !== true || hasLocalToolCall)
      ) {
        result.add(part.toolCallId);
      }
    }
  }

  return result;
}
