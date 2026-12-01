"use client";

import { useEffect } from "react";
import type { ChatListItem, SetupStatus, Viewer } from "@/lib/chat/types";

export const CHAT_BOOTSTRAP_SYNC_EVENT = "eve-chat:bootstrap-sync";

export type ChatBootstrapSyncDetail = {
  readonly chats: readonly ChatListItem[];
  readonly nextCursor: string | null;
  readonly setupStatus: SetupStatus;
  readonly viewer: Viewer | null;
};

/**
 * Publishes the session-dependent bootstrap (viewer, setup, history) after the
 * shell has already rendered from build-time-safe defaults.
 */
export function AgentChatBootstrapSync({
  chats,
  nextCursor,
  setupStatus,
  viewer,
}: ChatBootstrapSyncDetail) {
  useEffect(() => {
    const detail = { chats, nextCursor, setupStatus, viewer };
    const target = window as Window & {
      __eveChatBootstrapSync?: ChatBootstrapSyncDetail;
    };

    target.__eveChatBootstrapSync = detail;
    window.dispatchEvent(new CustomEvent(CHAT_BOOTSTRAP_SYNC_EVENT, { detail }));
  }, [chats, nextCursor, setupStatus, viewer]);

  return null;
}
