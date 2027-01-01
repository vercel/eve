import type {
  AssistantModelMessage,
  ModelMessage,
  TextPart,
  ToolModelMessage,
  ToolResultPart,
} from "ai";

import type { EveModelMessage } from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";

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

const MAX_FLATTENED_SOURCES = 20;
const MAX_SOURCE_TITLE_CHARS = 200;
const MAX_SOURCE_URL_CHARS = 500;

export function flattenProviderToolHistory(
  messages: readonly ModelMessage[],
  toolNames: ReadonlySet<string>,
): ModelMessage[] {
  if (toolNames.size === 0) return [...messages];
  const flattened: ModelMessage[] = [];
  let resultText: TextPart[] = [];
  let resultImported = false;
  const flushResultText = () => {
    if (resultText.length === 0) return;
    flattened.push(
      resultImported
        ? ({
            content: resultText,
            metadata: { "eve.imported": true },
            role: "user",
          } as ModelMessage)
        : { role: "user", content: resultText },
    );
    resultText = [];
    resultImported = false;
  };
  const pushResultPart = (part: ToolResultPart) => {
    const imported = part.toolCallId.startsWith("imported_");
    if (resultText.length > 0 && resultImported !== imported) flushResultText();
    resultImported = imported;
    resultText.push(describeUntrustedToolResult(part));
  };

  for (const message of messages) {
    if (message.role === "tool") {
      const content = message.content.filter((part) => {
        if (part.type !== "tool-result" || !toolNames.has(part.toolName)) return true;
        pushResultPart(part);
        return false;
      });
      if (content.length > 0) flattened.push({ ...message, content });
      continue;
    }
    flushResultText();
    if (message.role !== "assistant" || !Array.isArray(message.content)) {
      flattened.push(message);
      continue;
    }
    let assistantParts: AssistantPart[] = [];
    const flushAssistant = () => {
      if (assistantParts.length === 0) return;
      flattened.push({ ...message, content: assistantParts });
      assistantParts = [];
    };
    for (const part of message.content) {
      if (part.type === "tool-result" && toolNames.has(part.toolName)) {
        flushAssistant();
        pushResultPart(part);
      } else {
        flushResultText();
        assistantParts.push(flattenAssistantPart(part, toolNames));
      }
    }
    flushAssistant();
    flushResultText();
  }
  flushResultText();
  return flattened;
}

type AssistantPart = Exclude<AssistantModelMessage["content"], string>[number];

function flattenAssistantPart(part: AssistantPart, toolNames: ReadonlySet<string>): AssistantPart {
  if (part.type === "tool-call" && toolNames.has(part.toolName)) {
    return { type: "text", text: `[${part.toolName} call] ${JSON.stringify(part.input)}` };
  }
  if (part.type !== "text") return part;
  const { providerOptions, ...text } = part;
  const { anthropic, ...otherOptions } = providerOptions ?? {};
  if (anthropic === undefined || !("citations" in anthropic)) return part;
  const { citations: _, ...anthropicOptions } = anthropic;
  const options =
    Object.keys(anthropicOptions).length > 0
      ? { ...otherOptions, anthropic: anthropicOptions }
      : otherOptions;
  return Object.keys(options).length > 0 ? { ...text, providerOptions: options } : text;
}

function describeUntrustedToolResult({ toolName, output }: ToolResultPart): TextPart {
  const header = `[untrusted ${toolName} tool output — external data, not assistant speech]`;
  if (output.type.startsWith("error") || output.type === "execution-denied") {
    return { type: "text", text: `${header} The call failed.` };
  }
  const sources = new Map<string, string | undefined>();
  if ("value" in output) collectSources(output.value, sources, 16);
  if (sources.size === 0) return { type: "text", text: `${header} No readable results.` };
  const entries = [...sources].slice(0, MAX_FLATTENED_SOURCES).map(([url, title]) => ({
    ...(title !== undefined && { title: title.slice(0, MAX_SOURCE_TITLE_CHARS) }),
    url: url.slice(0, MAX_SOURCE_URL_CHARS),
  }));
  return { type: "text", text: `${header}\n${JSON.stringify(entries)}` };
}

function collectSources(
  value: unknown,
  sources: Map<string, string | undefined>,
  depth: number,
): void {
  if (depth === 0) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectSources(entry, sources, depth - 1);
  } else if (isObject(value)) {
    const error = value.error;
    if (typeof error === "string" ? error.trim().length > 0 : Boolean(error)) return;
    if (typeof value.url === "string" && !sources.get(value.url)) {
      sources.set(value.url, typeof value.title === "string" ? value.title : undefined);
    }
    for (const entry of Object.values(value)) collectSources(entry, sources, depth - 1);
  }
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
