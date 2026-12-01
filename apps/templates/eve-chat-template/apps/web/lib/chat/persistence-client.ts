"use client";

import type { ClientSessionState, SessionStreamEvent } from "eve/client";
import {
  appendChatEventAction,
  checkSendLimitAction,
  clearChatPendingMessageAction,
  createChatAction,
  deleteChatAction,
  markChatPendingMessageAction,
  saveChatSessionStateAction,
  saveChatSnapshotAction,
} from "@/app/actions/chat";
import {
  appendLocalChatEvent,
  clearLocalChatPendingMessage,
  createLocalChat,
  deleteLocalChat,
  getLocalChat,
  listLocalChats,
  markLocalChatPendingMessage,
  saveLocalChatSession,
  saveLocalChatSnapshot,
} from "./local-store";
import type { ActiveChat, StorageMode } from "./types";

/** Chat persistence picks browser storage or the database once, for every call. */
const inBrowser = (storageMode: StorageMode) => storageMode === "browser";

export function listClientChats(storageMode: StorageMode) {
  return inBrowser(storageMode) ? listLocalChats() : [];
}

export async function getClientChat(
  storageMode: StorageMode,
  chatId: string,
): Promise<ActiveChat | null> {
  if (inBrowser(storageMode)) {
    return getLocalChat(chatId);
  }

  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}`);

  if (!response.ok) {
    throw new Error(response.status === 404 ? "Chat not found." : "Failed to load chat history.");
  }

  const data = (await response.json()) as { readonly chat: ActiveChat | null };

  return data.chat;
}

export async function createClientChat(
  storageMode: StorageMode,
  input?: { readonly pendingUserMessage?: string },
) {
  return inBrowser(storageMode)
    ? createLocalChat(input?.pendingUserMessage)
    : createChatAction(input);
}

export async function deleteClientChat(storageMode: StorageMode, chatId: string) {
  if (!inBrowser(storageMode)) {
    await deleteChatAction(chatId);
    return;
  }

  deleteLocalChat(chatId);
}

export async function checkClientSendLimit(
  storageMode: StorageMode,
  input?: { readonly message?: string },
) {
  return inBrowser(storageMode) ? ({ allowed: true } as const) : checkSendLimitAction(input);
}

export async function markClientChatPendingMessage(
  storageMode: StorageMode,
  input: { readonly chatId: string; readonly message: string },
) {
  return inBrowser(storageMode)
    ? markLocalChatPendingMessage(input.chatId, input.message)
    : markChatPendingMessageAction(input);
}

export async function clearClientChatPendingMessage(storageMode: StorageMode, chatId: string) {
  if (!inBrowser(storageMode)) {
    await clearChatPendingMessageAction(chatId);
    return;
  }

  clearLocalChatPendingMessage(chatId);
}

export async function appendClientChatEvent(
  storageMode: StorageMode,
  input: {
    readonly chatId: string;
    readonly event: SessionStreamEvent;
    readonly eventIndex: number;
  },
) {
  if (!inBrowser(storageMode)) {
    await appendChatEventAction(input);
    return;
  }

  appendLocalChatEvent(input);
}

export async function saveClientChatSession(
  storageMode: StorageMode,
  input: { readonly chatId: string; readonly session: ClientSessionState },
) {
  if (!inBrowser(storageMode)) {
    await saveChatSessionStateAction(input);
    return;
  }

  saveLocalChatSession(input.chatId, input.session);
}

export async function saveClientChatSnapshot(
  storageMode: StorageMode,
  input: {
    readonly chatId: string;
    readonly events: readonly SessionStreamEvent[];
    readonly session: ClientSessionState | undefined;
  },
) {
  if (!inBrowser(storageMode)) {
    await saveChatSnapshotAction(input);
    return;
  }

  saveLocalChatSnapshot(input);
}
