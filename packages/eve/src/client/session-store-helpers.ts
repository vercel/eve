import { interaction } from "#protocol/session-projection/public-view.js";
import { failure } from "#protocol/session-projection/ui-selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { ConversationState } from "#client/conversation-state.js";
import { SessionFailedError, TurnFailedError } from "#client/recorded-failure-error.js";
import type { SendTurnPayload } from "#client/types.js";
import type { MessageContent } from "#shared/message-content.js";

export function assertAnswerable(input: SendTurnPayload, conversation: ConversationState): void {
  for (const { interactionId } of input.answers ?? []) {
    const status = interaction(conversation.view, interactionId)?.status;
    if (status !== undefined && status !== "open") {
      throw new Error(`Input request ${interactionId} was already answered.`);
    }
  }
}

export function assertExclusiveTurnInput(input: SendTurnPayload): void {
  if ((input.message !== undefined) === (input.answers !== undefined)) {
    throw new Error("A turn requires exactly one of message or answers.");
  }
}

export function summarizeMessage(message: MessageContent): string {
  if (typeof message === "string") return message;
  return message
    .flatMap((part) =>
      part.type === "text"
        ? [part.text]
        : part.type === "file"
          ? [part.filename ? `[file: ${part.filename}]` : "[file]"]
          : [],
    )
    .join("\n");
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function recordedFailure(
  view: SessionView,
  turnId: string | undefined,
): TurnFailedError | SessionFailedError | undefined {
  const info = failure(view, turnId);
  if (info === undefined) return undefined;
  const turnFailed = turnId !== undefined && view.turns[turnId]?.outcome === "failed";
  return turnFailed ? new TurnFailedError(turnId, info) : new SessionFailedError(info);
}
