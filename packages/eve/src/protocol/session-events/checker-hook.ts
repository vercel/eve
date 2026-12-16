import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

export type StreamLineChecker = (view: SessionView, line: StoredLine, position: number) => void;

let registeredChecker: StreamLineChecker | undefined;

export function registerStreamLineChecker(checker: StreamLineChecker): void {
  registeredChecker = checker;
}

export function checkStreamLineIfRegistered(
  view: SessionView,
  line: StoredLine,
  position: number,
): void {
  registeredChecker?.(view, line, position);
}
