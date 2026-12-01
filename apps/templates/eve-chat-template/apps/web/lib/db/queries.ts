import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, lt, or, sql } from "drizzle-orm";
import type { ClientSessionState, SessionStreamEvent } from "eve/client";
import { isChatTurnSettledEvent } from "../chat/events";
import type { ActiveChat, ChatListItem, ChatListPage } from "../chat/types";
import { createFallbackTitle, DEFAULT_CHAT_TITLE } from "../chat/title";
import { chat, chatEvent } from "./schema";
import { db } from "./client";

const CHAT_HISTORY_PAGE_SIZE = 20;

const CHAT_LIST_COLUMNS = {
  id: chat.id,
  title: chat.title,
  updatedAt: chat.updatedAt,
};

type ChatRow = { readonly id: string; readonly title: string; readonly updatedAt: Date };

function toChatListItem(row: ChatRow): ChatListItem {
  return { id: row.id, title: row.title, updatedAt: row.updatedAt.toISOString() };
}

function encodeChatCursor(updatedAt: Date, id: string) {
  return `${updatedAt.toISOString()}::${id}`;
}

function decodeChatCursor(cursor: string) {
  const [updatedAtRaw, id] = cursor.split("::");
  const updatedAt = updatedAtRaw ? new Date(updatedAtRaw) : null;

  if (!id || !updatedAt || Number.isNaN(updatedAt.getTime())) {
    return null;
  }

  return { id, updatedAt };
}

export async function listChatsPageByUser(
  userId: string,
  cursor?: string | null,
): Promise<ChatListPage> {
  const cursorValue = cursor?.trim();
  const parsedCursor = cursorValue ? decodeChatCursor(cursorValue) : null;
  const rows = await db
    .select(CHAT_LIST_COLUMNS)
    .from(chat)
    .where(
      and(
        eq(chat.userId, userId),
        parsedCursor
          ? or(
              lt(chat.updatedAt, parsedCursor.updatedAt),
              and(eq(chat.updatedAt, parsedCursor.updatedAt), lt(chat.id, parsedCursor.id)),
            )
          : undefined,
      ),
    )
    .orderBy(desc(chat.updatedAt), desc(chat.id))
    .limit(CHAT_HISTORY_PAGE_SIZE + 1);

  const hasMore = rows.length > CHAT_HISTORY_PAGE_SIZE;
  const pageRows = hasMore ? rows.slice(0, CHAT_HISTORY_PAGE_SIZE) : rows;
  const last = pageRows[pageRows.length - 1];

  return {
    items: pageRows.map(toChatListItem),
    nextCursor: hasMore && last ? encodeChatCursor(last.updatedAt, last.id) : null,
  };
}

export async function createChat(
  userId: string,
  {
    pendingUserMessage,
  }: {
    readonly pendingUserMessage?: string;
  } = {},
) {
  const pendingMessage = pendingUserMessage?.trim();
  const [row] = await db
    .insert(chat)
    .values({
      id: randomUUID(),
      pendingUserMessage: pendingMessage || null,
      pendingUserMessageCreatedAt: pendingMessage ? new Date() : null,
      title: pendingMessage ? createFallbackTitle(pendingMessage) : DEFAULT_CHAT_TITLE,
      userId,
    })
    .returning(CHAT_LIST_COLUMNS);

  if (!row) {
    throw new Error("Failed to create chat.");
  }

  return toChatListItem(row);
}

export async function getChatForUser(chatId: string, userId: string): Promise<ActiveChat | null> {
  const [row] = await db
    .select({
      id: chat.id,
      title: chat.title,
      eveSession: chat.eveSession,
      pendingUserMessage: chat.pendingUserMessage,
      pendingUserMessageCreatedAt: chat.pendingUserMessageCreatedAt,
    })
    .from(chat)
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)))
    .limit(1);

  if (!row) {
    return null;
  }

  const events = await db
    .select({ createdAt: chatEvent.createdAt, event: chatEvent.event })
    .from(chatEvent)
    .where(eq(chatEvent.chatId, chatId))
    .orderBy(asc(chatEvent.eventIndex));

  const pendingMessageCreatedAt = row.pendingUserMessageCreatedAt;
  const hasCurrentTurnCompleted = Boolean(
    pendingMessageCreatedAt &&
    events.some(
      (eventRow) =>
        eventRow.createdAt >= pendingMessageCreatedAt && isChatTurnSettledEvent(eventRow.event),
    ),
  );

  return {
    events: events.map((eventRow) => eventRow.event),
    id: row.id,
    pendingUserMessage: hasCurrentTurnCompleted ? null : row.pendingUserMessage,
    session: row.eveSession ?? undefined,
    title: row.title,
  };
}

export async function markChatPendingMessage({
  chatId,
  message,
  userId,
}: {
  readonly chatId: string;
  readonly message: string;
  readonly userId: string;
}) {
  const pendingMessage = message.trim();

  if (!pendingMessage) {
    throw new Error("Message cannot be empty.");
  }

  const [row] = await db
    .update(chat)
    .set({
      pendingUserMessage: pendingMessage,
      pendingUserMessageCreatedAt: new Date(),
      title: sql<string>`
        case
          when ${chat.title} = ${DEFAULT_CHAT_TITLE}
          then ${createFallbackTitle(pendingMessage)}
          else ${chat.title}
        end
      `,
      updatedAt: new Date(),
    })
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)))
    .returning(CHAT_LIST_COLUMNS);

  if (!row) {
    throw new Error("Chat not found.");
  }

  return toChatListItem(row);
}

export async function clearChatPendingMessage({
  chatId,
  userId,
}: {
  readonly chatId: string;
  readonly userId: string;
}) {
  await db
    .update(chat)
    .set({ pendingUserMessage: null, pendingUserMessageCreatedAt: null })
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)));
}

export async function saveChatSessionState({
  chatId,
  session,
  userId,
}: {
  readonly chatId: string;
  readonly session: ClientSessionState;
  readonly userId: string;
}) {
  await db
    .update(chat)
    .set({ eveSession: session })
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)));
}

export async function appendChatEvent({
  chatId,
  event,
  eventIndex,
  userId,
}: {
  readonly chatId: string;
  readonly event: SessionStreamEvent;
  readonly eventIndex: number;
  readonly userId: string;
}) {
  await assertOwnedChat(chatId, userId);
  await writeChatEvents([{ chatId, event, eventIndex }]);
}

export async function saveChatSnapshot({
  chatId,
  events,
  session,
  userId,
}: {
  readonly chatId: string;
  readonly events: readonly SessionStreamEvent[];
  readonly session: ClientSessionState | undefined;
  readonly userId: string;
}) {
  await assertOwnedChat(chatId, userId);

  if (events.length > 0) {
    await writeChatEvents(events.map((event, eventIndex) => ({ chatId, event, eventIndex })));
  }

  await db
    .update(chat)
    .set({
      eveSession: session ?? null,
      pendingUserMessage: null,
      pendingUserMessageCreatedAt: null,
      updatedAt: new Date(),
    })
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)));
}

export async function deleteChatForUser(chatId: string, userId: string) {
  await db.delete(chat).where(and(eq(chat.id, chatId), eq(chat.userId, userId)));
}

async function assertOwnedChat(chatId: string, userId: string) {
  const [owned] = await db
    .select({ id: chat.id })
    .from(chat)
    .where(and(eq(chat.id, chatId), eq(chat.userId, userId)))
    .limit(1);

  if (!owned) {
    throw new Error("Chat not found.");
  }
}

async function writeChatEvents(
  rows: readonly {
    readonly chatId: string;
    readonly event: SessionStreamEvent;
    readonly eventIndex: number;
  }[],
) {
  await db
    .insert(chatEvent)
    .values(rows.map((row) => ({ ...row, id: randomUUID() })))
    .onConflictDoUpdate({
      set: { event: sql`excluded.event` },
      target: [chatEvent.chatId, chatEvent.eventIndex],
    });
}
