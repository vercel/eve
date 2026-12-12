import type { ModelMessage } from "ai";
import { groupMessageExchanges, splitMessages } from "ai";

import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  type EveMessage,
  type EveMessageContent,
  type EvePart,
  type EveToolResultPart,
  type EveUserMessage,
  isInjectedMessage,
} from "#shared/eve-message.js";

/** Partition of working history returned by {@link splitHistory}. */
export interface EveHistorySplit {
  readonly system: readonly EveMessage[];
  readonly opaque: readonly EveMessage[];
  readonly older: readonly EveMessage[];
  readonly recent: readonly EveMessage[];
}

/** Options controlling how {@link splitHistory} retains recent exchanges. */
export interface SplitHistoryOptions {
  readonly keepRecentExchanges?: number;
  readonly maxRecentTokens?: number;
  readonly estimate?: (messages: readonly EveMessage[]) => number;
  readonly keepCurrentTurn?: boolean;
}

/** Splits working history into leading system/opaque messages, older compactable messages, and recent turns. */
export function splitHistory(
  messages: readonly EveMessage[],
  options: SplitHistoryOptions = {},
): EveHistorySplit {
  const model = toAiSdkMessages(messages);
  const split =
    options.maxRecentTokens !== undefined
      ? splitMessages({
          countTokens: (slice: readonly ModelMessage[]) =>
            (options.estimate ?? estimateTokens)(fromAiSdkMessages(slice)),
          keepCurrentTurn: false,
          ...(options.keepRecentExchanges !== undefined && {
            keepRecentExchanges: options.keepRecentExchanges,
          }),
          maxRecentTokens: Math.max(0, options.maxRecentTokens),
          messages: model,
        })
      : splitMessages({
          keepCurrentTurn: false,
          keepRecentExchanges: options.keepRecentExchanges ?? 0,
          messages: model,
        });
  const systemCount = split.system.length;
  let opaqueCount = split.custom.length;
  while (
    systemCount + opaqueCount < messages.length &&
    isAnthropicCompactionMessage(messages[systemCount + opaqueCount]!)
  ) {
    opaqueCount += 1;
  }
  const head = systemCount + opaqueCount;
  const splitStart = Math.max(head, messages.length - split.recent.length);
  const anchor =
    options.keepCurrentTurn === false ? -1 : lastRealUserExchangeStart(messages, model, head);
  const start = anchor === -1 ? splitStart : Math.min(splitStart, anchor);
  return {
    older: messages.slice(head, start),
    opaque: messages.slice(systemCount, head),
    recent: messages.slice(start),
    system: messages.slice(0, systemCount),
  };
}

/** Metadata passed to the {@link mapToolResults} transform callback. */
export interface EveToolResultContext {
  readonly part: EveToolResultPart;
  readonly toolName: string;
  readonly role: "tool" | "assistant";
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly exchangesFromEnd: number;
}

/** Transforms tool-result parts across working history while preserving call identity. */
export function mapToolResults(
  messages: readonly EveMessage[],
  transform: (context: EveToolResultContext) => EveToolResultPart | undefined,
): EveMessage[] {
  const exchanges = groupMessageExchanges(toAiSdkMessages(messages));
  const messageIndexToToolOrdinal = new Map<number, number>();
  let totalToolExchanges = 0;
  for (const exchange of exchanges) {
    let hasResult = false;
    for (let idx = exchange.startIndex; idx < exchange.endIndex; idx += 1) {
      const msg = messages[idx];
      if (msg !== undefined && hasEveToolResultPart(msg)) {
        hasResult = true;
        break;
      }
    }
    if (!hasResult) continue;
    const ordinal = totalToolExchanges++;
    for (let idx = exchange.startIndex; idx < exchange.endIndex; idx += 1) {
      messageIndexToToolOrdinal.set(idx, ordinal);
    }
  }
  return messages.map((message, messageIndex) => {
    if (
      (message.role !== "tool" && message.role !== "assistant") ||
      typeof message.content === "string"
    ) {
      return message;
    }
    const toolOrdinal = messageIndexToToolOrdinal.get(messageIndex);
    if (toolOrdinal === undefined) return message;
    const exchangesFromEnd = totalToolExchanges - 1 - toolOrdinal;
    let changed = false;
    const nextContent = (message.content as readonly EvePart[]).map((part, partIndex) => {
      if (part.type !== "tool-result") return part;
      const next = transform({
        exchangesFromEnd,
        messageIndex,
        part,
        partIndex,
        role: message.role,
        toolName: part.toolName,
      });
      if (next === undefined || next === part) return part;
      if (
        next.type !== "tool-result" ||
        next.callId !== part.callId ||
        next.toolName !== part.toolName
      ) {
        throw new Error(
          `mapToolResults() cannot change tool result identity (expected tool-result ${part.toolName}/${part.callId}).`,
        );
      }
      changed = true;
      return next;
    });
    if (!changed) return message;
    return { ...message, content: nextContent } as EveMessage;
  });
}

/** Marks a message as a compaction summary. */
export function markSummaryMessage<Message extends EveMessage>(message: Message): Message {
  return { ...message, summary: true };
}

/** Returns `true` when `message` is marked as a compaction summary. */
export function isSummaryMessage(message: EveMessage): boolean {
  return message.summary === true;
}

/** Creates a user-role compaction summary message with `kind: "context.compaction"` and `summary: true`. */
export function createSummaryMessage(content: EveMessageContent): EveUserMessage {
  return markSummaryMessage({ content, kind: "context.compaction", role: "user" });
}

/** Result of separating existing summary messages from working history via {@link extractSummary}. */
export interface ExtractedSummary {
  readonly summary: EveMessage | undefined;
  readonly summaryIndex: number;
  readonly messages: readonly EveMessage[];
}

/** Separates marked summary messages from `messages`, returning the latest summary and remaining messages. */
export function extractSummary(messages: readonly EveMessage[]): ExtractedSummary {
  let summary: EveMessage | undefined;
  let summaryIndex = -1;
  const rest: EveMessage[] = [];
  messages.forEach((message, index) => {
    if (!isSummaryMessage(message)) {
      rest.push(message);
      return;
    }
    summary = message;
    summaryIndex = index;
  });
  return { messages: rest, summary, summaryIndex };
}

function isAnthropicCompactionMessage(message: EveMessage): boolean {
  if (message.role !== "assistant" || typeof message.content === "string") return false;
  return (
    message.content.length > 0 &&
    message.content.some(
      (part) => part.type === "provider-opaque" && part.kind === "anthropic.compaction",
    )
  );
}

function hasEveToolResultPart(message: EveMessage): boolean {
  return (
    (message.role === "tool" || message.role === "assistant") &&
    typeof message.content !== "string" &&
    message.content.some((part) => part.type === "tool-result")
  );
}

function isRealUserMessage(message: EveMessage): boolean {
  return (
    message.role === "user" &&
    !isSummaryMessage(message) &&
    !isInjectedMessage(message) &&
    (message.kind === undefined || message.kind === "user")
  );
}

function lastRealUserExchangeStart(
  messages: readonly EveMessage[],
  model: readonly ModelMessage[],
  head: number,
): number {
  const exchanges = groupMessageExchanges(model);
  for (let i = exchanges.length - 1; i >= 0; i -= 1) {
    const exchange = exchanges[i]!;
    if (exchange.startIndex < head) break;
    const first = messages[exchange.startIndex];
    if (first !== undefined && isRealUserMessage(first)) {
      return exchange.startIndex;
    }
  }
  return -1;
}
