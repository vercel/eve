import type { MessageValidationIssue, ModelMessage } from "ai";
import { isSummaryMessage, splitMessages, validateModelMessages } from "ai";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import { CompactionResultOverLimitError } from "#shared/compaction-over-limit-error.js";
import { isObject } from "#shared/guards.js";

function holdsNativeCompactionHead(message: ModelMessage | undefined): boolean {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return false;
  return message.content.some(
    (part) =>
      part.type === "text" &&
      isObject(part.providerOptions) &&
      isObject(part.providerOptions.anthropic) &&
      part.providerOptions.anthropic.type === "compaction",
  );
}

const KEEP_PAIR = "Keep or remove a call together with its result.";

export function checkHistory(
  before: readonly HarnessModelMessage[],
  after: readonly ModelMessage[],
  input: {
    readonly limit: number;
    readonly scale?: number;
  },
): HarnessModelMessage[] {
  const subject = "The compaction strategy's history";
  let messages: HarnessModelMessage[];
  try {
    messages = validateHarnessModelMessages(after);
  } catch {
    throw new Error(
      `${subject} has a user message without a kind. Keep the messages eve passed, and give every new user message a kind.`,
    );
  }
  if (messages.length === 0 && before.length > 0) {
    throw new Error(
      `${subject} is empty. Keep at least the messages the model needs to continue, or return undefined to leave the history as it is.`,
    );
  }
  const validated = validateModelMessages({ messages, previousMessages: before });
  if (!validated.valid) throw issueError(subject, validated.issues[0]);
  const pendingProviderCalls = unansweredProviderCalls(before);
  for (const callId of unansweredProviderCalls(messages)) {
    if (!pendingProviderCalls.has(callId)) throw missingResultError(subject, callId);
  }
  const summaries = messages.flatMap((message, index) =>
    isSummaryMessage(message) ? [index] : [],
  );
  const { custom, system } = splitMessages({ keepRecentExchanges: 0, messages });
  let head = system.length + custom.length;
  while (head < messages.length && holdsNativeCompactionHead(messages[head])) head += 1;
  const atTail = (index: number) =>
    index + 1 === messages.length ||
    (index + 2 === messages.length && messages.at(-1)?.role === "user");
  if (summaries.length > 1 || summaries.some((index) => index !== head && !atTail(index))) {
    throw new Error(
      `${subject} has a checkpoint in the middle of the messages. A checkpoint goes first, right after the provider-opaque items that open the history, or last, followed by at most one user message.`,
    );
  }
  const size = estimateTokens(messages, input.scale);
  if (size > input.limit) {
    throw new CompactionResultOverLimitError(
      `${subject} is ~${Math.round(size)} tokens; the limit is ~${Math.round(input.limit)}.`,
    );
  }
  return messages;
}

function issueError(subject: string, issue: MessageValidationIssue): Error {
  const { code, message, toolCallId } = issue;
  if (toolCallId === undefined) return new Error(`${subject} is invalid. ${message} ${KEEP_PAIR}`);
  switch (code) {
    case "missing-tool-result":
    case "pending-tool-call-changed":
      return missingResultError(subject, toolCallId);
    case "orphaned-tool-result":
      return new Error(
        `${subject} answers tool call ${toolCallId}, which no earlier message made. ${KEEP_PAIR}`,
      );
    case "duplicate-tool-result":
      return new Error(`${subject} answers tool call ${toolCallId} a second time. ${KEEP_PAIR}`);
    default:
      return new Error(`${subject} is invalid. ${message}`);
  }
}

function missingResultError(subject: string, toolCallId: string): Error {
  return new Error(`${subject} keeps tool call ${toolCallId} but not its result. ${KEEP_PAIR}`);
}

function unansweredProviderCalls(messages: readonly ModelMessage[]): Set<string> {
  const calls = new Set<string>();
  const answered = new Set<string>();
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-result") answered.add(part.toolCallId);
      if (part.type === "tool-call" && part.providerExecuted === true) calls.add(part.toolCallId);
    }
  }
  for (const callId of answered) calls.delete(callId);
  return calls;
}
