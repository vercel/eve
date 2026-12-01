"use client";

import type { ClientSessionState, SessionStreamEvent } from "eve/client";
import { createFallbackTitle, DEFAULT_CHAT_TITLE } from "./title";
import type { ActiveChat, ChatListItem } from "./types";

const STORAGE_KEY = "eve-chat-template:chats";
// 2: chats saved before eve v27 hold v26 events and cursors; drop them rather than mix streams.
const STORAGE_VERSION = 2;
const MAX_STORED_CHATS = 50;

type StoredChat = ActiveChat & {
  readonly updatedAt: string;
};

type StoredChatState = {
  readonly chats: readonly StoredChat[];
  readonly version: typeof STORAGE_VERSION;
};

export function listLocalChats(): ChatListItem[] {
  return readChats().map(toListItem);
}

export function getLocalChat(chatId: string): ActiveChat | null {
  const chat = readChats().find((item) => item.id === chatId);

  return chat ? toActiveChat(chat) : null;
}

export function createLocalChat(pendingUserMessage?: string) {
  const pendingMessage = pendingUserMessage?.trim() || null;
  const chat: StoredChat = {
    events: [],
    id: crypto.randomUUID(),
    pendingUserMessage: pendingMessage,
    session: undefined,
    title: pendingMessage ? createFallbackTitle(pendingMessage) : DEFAULT_CHAT_TITLE,
    updatedAt: new Date().toISOString(),
  };

  writeChats([chat, ...readChats()]);

  return toListItem(chat);
}

export function deleteLocalChat(chatId: string) {
  writeChats(readChats().filter((chat) => chat.id !== chatId));
}

export function markLocalChatPendingMessage(chatId: string, message: string) {
  const pendingMessage = message.trim();

  if (!pendingMessage) {
    throw new Error("Message cannot be empty.");
  }

  return updateChat(chatId, (chat) => ({
    ...chat,
    pendingUserMessage: pendingMessage,
    title: chat.title === DEFAULT_CHAT_TITLE ? createFallbackTitle(pendingMessage) : chat.title,
    updatedAt: new Date().toISOString(),
  }));
}

export function clearLocalChatPendingMessage(chatId: string) {
  updateChat(chatId, (chat) => ({ ...chat, pendingUserMessage: null }));
}

export function appendLocalChatEvent({
  chatId,
  event,
  eventIndex,
}: {
  readonly chatId: string;
  readonly event: SessionStreamEvent;
  readonly eventIndex: number;
}) {
  updateChat(chatId, (chat) => {
    const events = [...chat.events];

    if (eventIndex >= events.length) {
      events.push(event);
    } else {
      events[eventIndex] = event;
    }

    return { ...chat, events };
  });
}

export function saveLocalChatSession(chatId: string, session: ClientSessionState) {
  updateChat(chatId, (chat) => ({ ...chat, session }));
}

export function saveLocalChatSnapshot({
  chatId,
  events,
  session,
}: {
  readonly chatId: string;
  readonly events: readonly SessionStreamEvent[];
  readonly session: ClientSessionState | undefined;
}) {
  updateChat(chatId, (chat) => ({
    ...chat,
    events: [...events, ...chat.events.slice(events.length)],
    pendingUserMessage: null,
    session,
    updatedAt: new Date().toISOString(),
  }));
}

function updateChat(chatId: string, update: (chat: StoredChat) => StoredChat) {
  const currentChat = readChats().find((chat) => chat.id === chatId);

  if (!currentChat) {
    throw new Error("Chat not found.");
  }

  const updatedChat = update(currentChat);

  writeChats(readChats().map((chat) => (chat.id === chatId ? updatedChat : chat)));

  return updatedChat;
}

function writeChats(chats: readonly StoredChat[]) {
  const nextChats = [...chats]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, MAX_STORED_CHATS);

  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ chats: nextChats, version: STORAGE_VERSION } satisfies StoredChatState),
    );
  } catch {
    throw new Error("Browser storage is full. Delete an older chat and try again.");
  }
}

function readChats(): readonly StoredChat[] {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "null",
    ) as Partial<StoredChatState> | null;

    if (parsed?.version !== STORAGE_VERSION || !Array.isArray(parsed.chats)) {
      return [];
    }

    return parsed.chats.filter(isStoredChat);
  } catch {
    return [];
  }
}

function isStoredChat(value: unknown): value is StoredChat {
  if (!value || typeof value !== "object") {
    return false;
  }

  const chat = value as Partial<StoredChat>;

  return (
    typeof chat.id === "string" &&
    typeof chat.title === "string" &&
    typeof chat.updatedAt === "string" &&
    Array.isArray(chat.events)
  );
}

function toActiveChat(chat: StoredChat): ActiveChat {
  return {
    events: chat.events,
    id: chat.id,
    pendingUserMessage: chat.pendingUserMessage ?? null,
    session: chat.session,
    title: chat.title,
  };
}

function toListItem(chat: StoredChat): ChatListItem {
  return { id: chat.id, title: chat.title, updatedAt: chat.updatedAt };
}
