import type { ModelMessage, ToolResultPart } from "ai";
import { splitMessages } from "ai";
import { mapToolResults as mapModelToolResults } from "ai";

type ToolResultOutput = ToolResultPart["output"];

import {
  type EveMessage,
  type EveMessageContent,
  type EvePart,
  type EveToolResultPart,
  type EveUserMessage,
} from "#shared/eve-message.js";
import {
  fromAiSdkMessages,
  toAiSdkMessage,
  toAiSdkMessages,
} from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";

/** What `splitHistory()` returns: the history in the four parts a compaction decides between. */
export interface EveHistorySplit {
  /** Leading system messages. */
  readonly system: EveMessage[];
  /** Leading provider items, such as a native compaction record, which stay ahead of any summary. */
  readonly opaque: EveMessage[];
  /** Older messages a strategy may summarize, prune, or drop. */
  readonly older: EveMessage[];
  /** Recent messages, kept verbatim along tool-exchange boundaries. */
  readonly recent: EveMessage[];
}

/** What `splitHistory()` splits on. */
export interface SplitHistoryOptions {
  /** How many trailing exchanges the recent part keeps at most. */
  readonly keepRecentExchanges?: number;
  /** How many tokens at most the recent part may hold, measured with `estimate`. */
  readonly maxRecentTokens?: number;
  /** eve's token estimate of a message slice. Defaults to `estimateTokens`. */
  readonly estimate?: (messages: readonly EveMessage[]) => number;
  /**
   * Keep the last user turn out of `older` even when it exceeds the budgets. Defaults to `true`.
   * eve's framework messages, such as `execution.continuation`, do not start a turn.
   */
  readonly keepCurrentTurn?: boolean;
}

/**
 * Splits `messages` into the parts a compaction decides between without breaking a tool call from
 * its results. `[...system, ...opaque, ...older, ...recent]` is the history, unchanged.
 *
 * ```ts
 * defineHarness({
 *   compact: async (ctx) => {
 *     const { older, recent } = splitHistory(ctx.history, { maxRecentTokens: 20_000 });
 *     return older.length === 0 ? undefined : [...recent];
 *   },
 * });
 * ```
 */
export function splitHistory(
  messages: readonly EveMessage[],
  options: SplitHistoryOptions = {},
): EveHistorySplit {
  const model = toAiSdkMessages(messages);
  const keepCurrentTurn = options.keepCurrentTurn ?? true;
  const split =
    options.maxRecentTokens !== undefined
      ? splitMessages({
          countTokens: (slice: readonly ModelMessage[]) =>
            (options.estimate ?? estimateTokens)(fromAiSdkMessages(slice)),
          keepCurrentTurn,
          ...(options.keepRecentExchanges !== undefined && {
            keepRecentExchanges: options.keepRecentExchanges,
          }),
          maxRecentTokens: Math.max(0, options.maxRecentTokens),
          messages: model,
        })
      : splitMessages({
          keepCurrentTurn,
          keepRecentExchanges: options.keepRecentExchanges ?? 0,
          messages: model,
        });
  const head = split.system.length + split.custom.length;
  const splitStart = messages.length - split.recent.length;
  const anchor = options.keepCurrentTurn === false ? -1 : lastRealUserIndex(messages);
  const start = anchor === -1 ? splitStart : Math.min(splitStart, anchor);
  let at = 0;
  const take = (count: number): EveMessage[] => {
    const part = messages.slice(at, at + count);
    at += count;
    return part;
  };
  return {
    system: take(split.system.length),
    opaque: take(split.custom.length),
    older: messages.slice(head, start),
    recent: messages.slice(start),
  };
}

/** What `mapToolResults()` tells the callback about the result it may rewrite. */
export interface EveToolResultContext {
  /** The result as the history holds it. */
  readonly part: EveToolResultPart;
  /** The tool's name. */
  readonly toolName: string;
  /** Whether the result sits in a client `tool` message or a provider-executed assistant one. */
  readonly role: "tool" | "assistant";
  /** The index of the message in the history. */
  readonly messageIndex: number;
  /** The index of the result inside that message. */
  readonly partIndex: number;
  /** `0` for the latest tool exchange, `1` for the one before it, and so on. */
  readonly exchangesFromEnd: number;
}

/**
 * Rewrites tool results in `messages`, such as capping oversized outputs, without deleting a call's
 * results. Returning `undefined` leaves that result as it is.
 *
 * ```ts
 * const capped = mapToolResults(ctx.history, ({ exchangesFromEnd, part }) =>
 *   exchangesFromEnd > 1 ? { ...part, output: shorten(part.output) } : undefined,
 * );
 * ```
 */
export function mapToolResults(
  messages: readonly EveMessage[],
  transform: (context: EveToolResultContext) => EveToolResultPart | undefined,
): EveMessage[] {
  const mapped = mapModelToolResults(toAiSdkMessages(messages), (context) => {
    const part = partAt(messages, context.messageIndex, context.partIndex);
    if (part?.type !== "tool-result") return undefined;
    const next = transform({
      exchangesFromEnd: context.exchangesFromEnd,
      messageIndex: context.messageIndex,
      part,
      partIndex: context.partIndex,
      role: context.role,
      toolName: context.toolName,
    });
    return next === undefined ? undefined : outputOf(next);
  });
  return fromAiSdkMessages(mapped);
}

/**
 * Marks `message` as a compaction summary. A summary is never sent to a provider as a flag, and
 * eve's own compaction reads it back as the previous checkpoint.
 */
export function markSummaryMessage<Message extends EveMessage>(message: Message): Message {
  return { ...message, summary: true };
}

/** Returns `true` when `message` is a compaction summary, from `markSummaryMessage()`. */
export function isSummaryMessage(message: EveMessage): boolean {
  return message.summary === true;
}

/** A user message that carries a compaction summary, as eve's own compaction writes it. */
export function createSummaryMessage(content: EveMessageContent): EveUserMessage {
  return markSummaryMessage({ content, kind: "context.compaction", role: "user" });
}

/** What `extractSummary()` returns: the last summary, where it was, and the history without it. */
export interface ExtractedSummary {
  /** The last marked summary, or `undefined` when the history holds none. */
  readonly summary: EveMessage | undefined;
  /** The index of `summary` in the input history, or `-1`. */
  readonly summaryIndex: number;
  /** Every message that is not a summary, in order. */
  readonly messages: EveMessage[];
}

/**
 * Removes the history's compaction summaries so a strategy can fold the last one into a new
 * summary instead of adding a second one.
 */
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

function lastRealUserIndex(messages: readonly EveMessage[]): number {
  return messages.findLastIndex(
    (message) => message.role === "user" && (message.kind === undefined || message.kind === "user"),
  );
}

function partAt(
  messages: readonly EveMessage[],
  messageIndex: number,
  partIndex: number,
): EvePart | undefined {
  const content = messages[messageIndex]?.content;
  return typeof content === "string" ? undefined : content?.[partIndex];
}

function outputOf(part: EveToolResultPart): ToolResultOutput {
  const message = toAiSdkMessage({ content: [part], role: "tool" }) as ModelMessage & {
    readonly content: readonly { readonly output: ToolResultOutput }[];
  };
  return message.content[0]!.output;
}
