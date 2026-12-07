import type { ModelMessage, ToolModelMessage } from "ai";

export function normalizeProviderToolHistory(input: {
  readonly messages: readonly ModelMessage[];
  readonly providerExecutedOutcomeIds: ReadonlySet<string>;
  readonly profile?: { readonly gateway: boolean; readonly provider: string };
}): { readonly messages: ModelMessage[]; readonly outcomeEndsResponse: boolean } {
  const toolCallIdsToNormalize = findProviderToolCallsToNormalize(input);
  if (input.providerExecutedOutcomeIds.size === 0) {
    return { messages: [...input.messages], outcomeEndsResponse: false };
  }

  const splitAfterProviderResult = input.profile?.gateway !== false;
  const preserveLocalToolAdjacency =
    input.profile?.gateway === true && input.profile.provider === "anthropic";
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
    let assistantHasLocalCall = false;
    const localCallParts: typeof message.content = [];
    const splits = message.content.some(
      (part) => part.type === "tool-result" && toolCallIdsToNormalize.has(part.toolCallId),
    );

    const flushAssistant = (): void => {
      if (assistantContent.length === 0) return;
      normalized.push({ ...message, content: assistantContent });
      assistantContent = [];
      assistantHasLocalCall = false;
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
        if (
          splitAfterProviderResult &&
          afterProviderResult &&
          part.type !== "tool-result" &&
          !(preserveLocalToolAdjacency && assistantHasLocalCall)
        ) {
          flushAssistant();
        }
        afterProviderResult = part.type === "tool-result";
        assistantHasLocalCall ||= isLocalCall;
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

export function awaitsProviderToolResult(messages: readonly ModelMessage[]): boolean {
  return awaitedProviderToolCallIds(messages).size > 0;
}

export function awaitedProviderToolCallIndex(
  messages: readonly ModelMessage[],
): number | undefined {
  if (awaitedProviderToolCallIds(messages).size === 0) return undefined;
  let index = messages.length;
  while (index > 0 && messages[index - 1]!.role === "tool") index -= 1;
  return index - 1;
}

export function awaitedProviderToolCallIds(messages: readonly ModelMessage[]): ReadonlySet<string> {
  let index = messages.length;
  while (index > 0 && messages[index - 1]!.role === "tool") index -= 1;
  let assistantStart = index;
  while (assistantStart > 0 && messages[assistantStart - 1]!.role === "assistant") {
    assistantStart -= 1;
  }
  if (index === messages.length || assistantStart === index) {
    return new Set();
  }
  const assistantParts = messages.slice(assistantStart, index).flatMap(contentParts);
  const answered = new Set<string>();
  for (const part of messages.slice(assistantStart).flatMap(contentParts)) {
    if (part.type === "tool-result") answered.add(part.toolCallId);
  }
  return new Set(
    assistantParts.flatMap((part) =>
      part.type === "tool-call" && part.providerExecuted === true && !answered.has(part.toolCallId)
        ? [part.toolCallId]
        : [],
    ),
  );
}

function contentParts(
  message: ModelMessage,
): readonly Extract<ModelMessage["content"], readonly unknown[]>[number][] {
  return Array.isArray(message.content) ? message.content : [];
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
