import { createV26HistoryReader, type V26HistoryReader } from "#backcompat/v26/history.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { isStoredLine, type StoredLine } from "#protocol/session-events/envelope.js";

export interface ActiveTurnLineDecoder {
  readonly isLegacy: boolean;
  read(record: unknown, position: number): StoredLine | undefined;
  fallbackLine(): StoredLine | undefined;
}

export function createActiveTurnLineDecoder(): ActiveTurnLineDecoder {
  let history: V26HistoryReader | undefined;
  let fallbackTurnId: string | undefined;
  return {
    get isLegacy() {
      return history !== undefined;
    },
    read(record, position) {
      const v26 = isV26Line(record);
      if (history === undefined && v26) {
        history = createV26HistoryReader();
      }
      const line =
        history === undefined
          ? isStoredLine(record)
            ? record
            : undefined
          : history.read(record, position);
      if (line !== undefined) {
        fallbackTurnId = undefined;
        return line;
      }
      if (v26) {
        const legacy = record as {
          readonly data?: Record<string, unknown>;
          readonly type?: unknown;
        };
        const type = legacy.type;
        if (
          type === "turn.completed" ||
          type === "turn.cancelled" ||
          type === "turn.failed" ||
          type === "session.completed" ||
          type === "session.failed"
        ) {
          fallbackTurnId = undefined;
        } else if (
          typeof legacy.data?.turnId === "string" &&
          type !== "session.started" &&
          type !== "session.waiting" &&
          type !== "context.cleared"
        ) {
          fallbackTurnId = legacy.data.turnId;
        }
      }
      return undefined;
    },
    fallbackLine() {
      if (fallbackTurnId === undefined) return undefined;
      return {
        progress: {
          data: { delta: "", partId: "v26_tail" },
          scope: { turnId: fallbackTurnId },
          type: "content.delta",
        },
      };
    },
  };
}
