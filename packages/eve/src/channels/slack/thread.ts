import type { SlackThread, SlackThreadMessage } from "#channels/slack/api.js";

/**
 * Boundary for {@link loadThreadContextMessages}. `"thread-root"` returns all
 * prior thread messages; `"last-agent-reply"` returns only messages after the
 * last agent-authored reply; a predicate returns only messages after the last
 * one it matches.
 */
export type ThreadContextSince =
  | "thread-root"
  | "last-agent-reply"
  | ((message: SlackThreadMessage) => boolean);

/** Options for {@link loadThreadContextMessages}. */
export interface LoadThreadContextMessagesOptions {
  /**
   * Boundary for returned context messages. Defaults to `"thread-root"`.
   *
   * Use `"last-agent-reply"` to include only user/thread messages
   * since the last agent-authored Slack reply. Pass a predicate
   * function for custom boundaries, such as "since the last message
   * that mentioned a particular user".
   */
  readonly since?: ThreadContextSince;
}

/**
 * Loads messages that are useful as background context for the current
 * Slack thread turn.
 *
 * Returns an empty array when `message` is the thread root. For thread
 * replies, reuses already loaded thread messages or refreshes the bound
 * Slack thread, then returns messages before the triggering message,
 * filtered by {@link options}. Formatting and model-message role choice
 * stay with the caller.
 */
export async function loadThreadContextMessages(
  thread: Pick<SlackThread, "recentMessages" | "refresh">,
  message: {
    readonly threadTs: string;
    readonly ts: string;
  },
  options: LoadThreadContextMessagesOptions = {},
): Promise<SlackThreadMessage[]> {
  if (isThreadRootMessage(message)) {
    return [];
  }

  if (thread.recentMessages.length === 0) {
    await thread.refresh();
  }
  const currentIndex = thread.recentMessages.findIndex((entry) => entry.ts === message.ts);
  const candidateMessages =
    currentIndex === -1
      ? thread.recentMessages.filter((entry) => compareSlackTs(entry.ts, message.ts) < 0)
      : thread.recentMessages.slice(0, currentIndex);
  const priorMessages = candidateMessages.filter(
    (entry) => entry.threadTs === message.threadTs && entry.ts !== message.ts,
  );

  return applySinceBoundary(priorMessages, options.since);
}

export function compareSlackTs(a: string, b: string): number {
  const parsedA = parseSlackTs(a);
  const parsedB = parseSlackTs(b);
  if (parsedA === undefined || parsedB === undefined) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (parsedA.seconds !== parsedB.seconds) return parsedA.seconds - parsedB.seconds;
  return parsedA.fraction - parsedB.fraction;
}

function parseSlackTs(
  ts: string,
): { readonly seconds: number; readonly fraction: number } | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(ts);
  if (match === null) return undefined;
  const seconds = Number(match[1]);
  const frac = match[2] ?? "";
  const fraction = frac.length === 0 ? 0 : Number(frac.padEnd(6, "0").slice(0, 6));
  return Number.isFinite(seconds) && Number.isFinite(fraction) ? { fraction, seconds } : undefined;
}

function isThreadRootMessage(message: { readonly threadTs: string; readonly ts: string }): boolean {
  return message.threadTs === message.ts;
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) {
      return index;
    }
  }
  return -1;
}

function applySinceBoundary(
  messages: readonly SlackThreadMessage[],
  since: ThreadContextSince | undefined,
): SlackThreadMessage[] {
  const boundary = since ?? "thread-root";
  if (typeof boundary === "function") {
    const lastMatchingIndex = findLastIndex(messages, boundary);
    return messages.slice(lastMatchingIndex + 1);
  }

  switch (boundary) {
    case "thread-root":
      return [...messages];
    case "last-agent-reply": {
      const lastAgentReplyIndex = findLastIndex(messages, (entry) => entry.isMe);
      return messages.slice(lastAgentReplyIndex + 1);
    }
  }
}
