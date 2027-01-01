import type { ModelMessage } from "ai";

import type { HistoryState } from "#context/keys.js";
import type { UserMessageKind } from "#harness/messages.js";
import { sha256Base64Url } from "#shared/sha256.js";

export interface Announcement {
  readonly value: string;
  render(previous: string | undefined): string | undefined;
  readonly initial?: string;
  readonly metadata?: Record<string, unknown>;
  readonly kind?: Extract<UserMessageKind, "context.instruction" | "context.state">;
  readonly placement?: "before_input" | "after_input";
}

export function announcementDigest(kind: unknown, content: unknown): string {
  return sha256Base64Url(JSON.stringify([kind, content])).slice(0, 22);
}

export function keptAnnouncements(
  state: HistoryState,
  history: readonly ModelMessage[],
): HistoryState {
  const held = new Set(
    history.flatMap((message) =>
      message.role === "user"
        ? [announcementDigest((message as { readonly kind?: unknown }).kind, message.content)]
        : [],
    ),
  );
  const kept = Object.entries(state.messages ?? {}).filter(([, digest]) => held.has(digest));
  if (kept.length === 0) return {};
  return {
    announcements: Object.fromEntries(
      kept.flatMap(([key]) => {
        const value = state.announcements?.[key];
        return value === undefined ? [] : [[key, value]];
      }),
    ),
    messages: Object.fromEntries(kept),
  };
}
