import type { EveModelMessage } from "#shared/eve-message.js";
import type { HistoryMessageKind } from "#shared/history-message.js";

const INJECTED_KINDS: ReadonlySet<HistoryMessageKind> = new Set([
  "memory.load",
  "context.instruction",
  "context.state",
  "context.compaction",
  "execution.retry",
]);

export function withoutInjected<Message extends EveModelMessage>(
  history: readonly Message[],
): Message[] {
  return history.filter((message, index) => {
    if (message.summary === true) return false;
    if (message.origin === "injected") return false;
    if (message.role === "user") {
      return message.kind === undefined || !INJECTED_KINDS.has(message.kind as HistoryMessageKind);
    }
    if (message.role !== "assistant") return true;
    const before = history[index - 1];
    return !(
      before?.role === "user" &&
      before.kind === "context.compaction" &&
      before.summary !== true
    );
  });
}
