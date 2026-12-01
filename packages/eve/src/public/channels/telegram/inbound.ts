import {
  asIdString,
  asNonEmptyString,
  asNumber,
  asRecord,
  asString,
} from "#public/channels/shared/json.js";
import { buildContextBlock } from "#public/channels/shared/platform.js";
import { isObject } from "#shared/guards.js";

/**
 * Telegram chat types the channel recognizes. Note: the channel parses
 * `channel` updates but never dispatches them to the agent.
 */
export type TelegramChatType = "channel" | "group" | "private" | "supergroup";

/** Telegram user metadata that inbound messages and callbacks carry. */
export interface TelegramUser {
  readonly firstName?: string;
  readonly id: string;
  readonly isBot: boolean;
  readonly languageCode?: string;
  readonly lastName?: string;
  readonly username?: string;
}

/** Telegram chat metadata that inbound messages carry. */
export interface TelegramChat {
  readonly id: string;
  readonly title?: string;
  readonly type: TelegramChatType;
  readonly username?: string;
}

/** Inbound Telegram file attachment. */
export interface TelegramAttachment {
  readonly fileId: string;
  readonly fileName?: string;
  readonly fileUniqueId?: string;
  readonly height?: number;
  readonly kind: "document" | "photo";
  readonly mediaType?: string;
  readonly size?: number;
  readonly width?: number;
}

/** Minimal Telegram message representation nested on replies/callbacks. */
export interface TelegramMessageReference {
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
  /** The message's text, which Telegram includes on a callback query's message. */
  readonly text?: string;
}

/**
 * Channel-owned representation of one inbound Telegram message. `text` and
 * `caption` default to `""` (never undefined), and `attachments` is always an
 * array (possibly empty).
 */
export interface TelegramMessage {
  readonly attachments: readonly TelegramAttachment[];
  readonly caption: string;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
  readonly raw: Record<string, unknown>;
  readonly replyToMessage?: TelegramMessageReference;
  readonly text: string;
}

/** Channel-owned representation of one inbound Telegram callback query. */
export interface TelegramCallbackQuery {
  readonly data?: string;
  readonly from: TelegramUser;
  readonly id: string;
  readonly message?: TelegramMessageReference;
  readonly raw: Record<string, unknown>;
}

/**
 * Discriminated union of inbound updates the channel handles. Switch on `kind`:
 * `"message"` carries `message`, `"callback_query"` carries `callbackQuery`.
 */
export type TelegramUpdate =
  | { readonly kind: "callback_query"; readonly callbackQuery: TelegramCallbackQuery }
  | { readonly kind: "message"; readonly message: TelegramMessage };

const TELEGRAM_RESPONSE_INSTRUCTIONS =
  "Reply for Telegram in concise plain text. Avoid tables, long code fences, " +
  "and formatting that depends on Markdown rendering.";

/**
 * Inbound identity and response guidance that {@link formatTelegramContextBlock}
 * renders into the model-visible context block.
 */
export interface TelegramInboundContext {
  readonly botUsername?: string;
  readonly chatId: string;
  readonly chatTitle?: string;
  readonly chatType: TelegramChatType;
  readonly isMentioned?: boolean;
  readonly messageId: string;
  readonly messageThreadId?: number;
  readonly userId?: string;
  readonly username?: string;
}

export function parseTelegramUpdate(value: unknown): TelegramUpdate | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const msg = parseTelegramMessage(rec.message);
  if (msg) return { kind: "message", message: msg };
  const cq = asRecord(rec.callback_query);
  const cqId = asNonEmptyString(cq?.id);
  const cqFrom = parseTelegramUser(cq?.from);
  if (cq && cqId && cqFrom) {
    return {
      kind: "callback_query",
      callbackQuery: {
        data: asString(cq.data),
        from: cqFrom,
        id: cqId,
        message: parseMessageReference(cq.message),
        raw: cq,
      },
    };
  }
  return null;
}

export function formatTelegramContextBlock(context: TelegramInboundContext): string {
  return buildContextBlock("telegram_context", [
    ["response_medium", "telegram"],
    ["response_instructions", TELEGRAM_RESPONSE_INSTRUCTIONS],
    ["chat_id", context.chatId],
    ["chat_type", context.chatType],
    ["chat_title", context.chatTitle],
    ["message_id", context.messageId],
    ["message_thread_id", context.messageThreadId],
    ["user_id", context.userId],
    ["username", context.username],
    ["bot_username", context.botUsername],
    ["is_mentioned", context.isMentioned],
  ]);
}

export function parseTelegramChatType(value: unknown): TelegramChatType | null {
  return value === "channel" || value === "group" || value === "private" || value === "supergroup"
    ? value
    : null;
}

function parseTelegramMessage(value: unknown): TelegramMessage | null {
  const rec = asRecord(value);
  const ref = parseMessageReference(rec);
  if (!rec || !ref) return null;
  const attachments: TelegramAttachment[] = [];
  if (Array.isArray(rec.photo)) {
    const best = rec.photo
      .filter(isObject)
      .map((p) => ({
        fileId: asString(p.file_id) ?? "",
        fileUniqueId: asString(p.file_unique_id),
        height: asNumber(p.height),
        size: asNumber(p.file_size),
        width: asNumber(p.width),
      }))
      .filter((p) => p.fileId.length > 0)
      .sort(
        (a, b) =>
          (b.size ?? (b.width ?? 0) * (b.height ?? 0)) -
          (a.size ?? (a.width ?? 0) * (a.height ?? 0)),
      )[0];
    if (best) {
      attachments.push({ ...best, fileName: "photo.jpg", kind: "photo", mediaType: "image/jpeg" });
    }
  }
  const doc = asRecord(rec.document);
  const docId = asString(doc?.file_id);
  if (doc && docId !== undefined) {
    attachments.push({
      fileId: docId,
      fileName: asString(doc.file_name),
      fileUniqueId: asString(doc.file_unique_id),
      kind: "document",
      mediaType: asString(doc.mime_type),
      size: asNumber(doc.file_size),
    });
  }
  return {
    attachments,
    caption: asString(rec.caption) ?? "",
    chat: ref.chat,
    from: ref.from,
    messageId: ref.messageId,
    messageThreadId: ref.messageThreadId,
    raw: rec,
    replyToMessage: parseMessageReference(rec.reply_to_message),
    text: asString(rec.text) ?? "",
  };
}

function parseMessageReference(value: unknown): TelegramMessageReference | undefined {
  const rec = asRecord(value);
  const chatRec = asRecord(rec?.chat);
  const chatId = asIdString(chatRec?.id);
  const chatType = parseTelegramChatType(chatRec?.type);
  const messageId = asIdString(rec?.message_id);
  if (!rec || !chatRec || !chatId || !chatType || !messageId) return undefined;
  return {
    chat: {
      id: chatId,
      title: asString(chatRec.title),
      type: chatType,
      username: asString(chatRec.username),
    },
    from: parseTelegramUser(rec.from),
    messageId,
    messageThreadId: asNumber(rec.message_thread_id),
    text: asString(rec.text),
  };
}

function parseTelegramUser(value: unknown): TelegramUser | undefined {
  const rec = asRecord(value);
  const id = asIdString(rec?.id);
  if (!rec || !id) return undefined;
  return {
    firstName: asString(rec.first_name),
    id,
    isBot: rec.is_bot === true,
    languageCode: asString(rec.language_code),
    lastName: asString(rec.last_name),
    username: asString(rec.username),
  };
}
