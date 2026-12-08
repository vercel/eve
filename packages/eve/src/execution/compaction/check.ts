import type { ModelMessage } from "ai";

import { CompactionResultOverLimitError } from "#shared/compaction-over-limit-error.js";
import { COMPACTION_CHECKPOINT_MARKER } from "#shared/compaction-checkpoint.js";
import {
  type HarnessModelMessage,
  isUserModelMessage,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { answersFollowCalls } from "#harness/session-machine/history.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";

export function checkHistory(
  before: readonly HarnessModelMessage[],
  after: readonly ModelMessage[],
  input: {
    readonly limit: number;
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
  const was = callsAndResults(before);
  const now = callsAndResults(messages);
  for (const callId of now.calls) {
    if (!now.results.has(callId) && (was.results.has(callId) || !was.calls.has(callId))) {
      throw new Error(
        `${subject} keeps tool call ${callId} but not its result. Keep or remove a call together with its result.`,
      );
    }
  }
  const misordered = answersFollowCalls(messages);
  if (misordered !== undefined) {
    throw new Error(
      `${subject} is invalid. ${misordered} Keep or remove a call together with its result.`,
    );
  }
  const checkpoints = messages.flatMap((message, index) =>
    isCheckpointMarker(message) ? [index] : [],
  );
  const afterOpaque = leadingOpaqueItems(messages);
  const atTail = (index: number) =>
    messages[index + 1]?.role === "assistant" &&
    (index + 2 === messages.length ||
      (index + 3 === messages.length && messages.at(-1)?.role === "user"));
  if (
    checkpoints.some((index) => index !== afterOpaque && !atTail(index)) ||
    checkpoints.length > 1
  ) {
    throw new Error(
      `${subject} has a checkpoint in the middle of the messages. A checkpoint goes first, right after the provider-opaque items that open the history, or last, followed by at most one user message.`,
    );
  }
  const size = estimateTokens(messages);
  if (size > input.limit) {
    throw new CompactionResultOverLimitError(
      `${subject} is ~${Math.round(size)} tokens; the limit is ~${Math.round(input.limit)}.`,
    );
  }
  return messages;
}

function callsAndResults(history: readonly ModelMessage[]) {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const message of history) {
    if (typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type === "tool-call") calls.add(part.toolCallId);
      if (part.type === "tool-result") results.add(part.toolCallId);
    }
  }
  return { calls, results };
}

function isCheckpointMarker(message: ModelMessage): boolean {
  return (
    isUserModelMessage(message) &&
    message.kind === "context.compaction" &&
    message.content === COMPACTION_CHECKPOINT_MARKER
  );
}

function leadingOpaqueItems(messages: readonly ModelMessage[]): number {
  const end = messages.findIndex(
    (message) =>
      message.role !== "assistant" ||
      !Array.isArray(message.content) ||
      !message.content.every((part) => part.type === "custom"),
  );
  return end === -1 ? messages.length : end;
}
