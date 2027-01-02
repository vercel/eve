import { describeFilePart } from "#attachments/file-part.js";
import type { SessionStateMap } from "#harness/types.js";
import type { ImportedMessage, ImportedPart } from "#protocol/session-events/families/delivery.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

const PENDING_HISTORY_STATE_KEY = "eve.session.pendingHistory";

export function toImportedHistoryMessages(
  history: readonly SessionHistoryMessage[],
): readonly ImportedMessage[] {
  return history.map((message): ImportedMessage => {
    const base =
      message.id === undefined ? { role: message.role } : { id: message.id, role: message.role };
    if (message.text !== undefined) return { ...base, text: message.text };
    const text = message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    const parts: readonly ImportedPart[] = message.parts.map((part): ImportedPart =>
      part.type === "file"
        ? { type: "file", ...describeFilePart(part.data, part.mediaType, part.filename) }
        : part,
    );
    return { ...base, parts, text };
  });
}

export function withPendingHistory(
  state: SessionStateMap | undefined,
  history: readonly SessionHistoryMessage[] | undefined,
): SessionStateMap | undefined {
  if (history === undefined || history.length === 0) return state;
  return { ...state, [PENDING_HISTORY_STATE_KEY]: history };
}

export function readPendingHistory(
  state: SessionStateMap | undefined,
): readonly SessionHistoryMessage[] {
  return (state?.[PENDING_HISTORY_STATE_KEY] as readonly SessionHistoryMessage[] | undefined) ?? [];
}

export function withoutPendingHistory(
  state: SessionStateMap | undefined,
): SessionStateMap | undefined {
  if (state === undefined || !(PENDING_HISTORY_STATE_KEY in state)) return state;
  const { [PENDING_HISTORY_STATE_KEY]: _pending, ...rest } = state;
  return rest;
}
