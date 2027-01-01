import type { TelegramChannelCredentials } from "#channels/telegram/credentials.js";
export type { TelegramChannelCredentials } from "#channels/telegram/credentials.js";

import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isObject } from "#shared/guards.js";
import { parseTelegramChatType, type TelegramChatType } from "#channels/telegram/inbound.js";
import { parseResponseBody } from "#channel/http.js";
import { splitMessageText } from "#channel/text.js";

/** Telegram bot token, materialized directly or from an async secret provider. */
export type TelegramBotToken = string | (() => string | Promise<string>);

/** Fetch implementation override for tests or non-standard runtimes. */
export type TelegramFetch = typeof fetch;

/** Credentials for the native Telegram channel. */

/**
 * Common options for the Telegram API helpers. `apiBaseUrl` defaults to
 * `https://api.telegram.org`; `fileBaseUrl` falls back to `apiBaseUrl` for file
 * downloads. `fetch` overrides the global fetch; `credentials` carries the bot token.
 */
export interface TelegramApiOptions {
  readonly apiBaseUrl?: string;
  readonly credentials?: TelegramChannelCredentials;
  readonly fetch?: TelegramFetch;
  readonly fileBaseUrl?: string;
}

/**
 * Decoded result of a Telegram JSON API call: `body` is the parsed response
 * (JSON object, string, or null); `ok` and `status` mirror the HTTP response.
 */
export interface TelegramApiResponse {
  readonly body: unknown;
  readonly ok: boolean;
  readonly status: number;
}

/** Minimal Telegram message object returned by channel write operations. */
export interface TelegramMessageResult {
  /** Telegram message id, or `""` when Telegram returned no message id. */
  readonly id: string;
  /** Telegram chat id associated with the message, when Telegram returned one. */
  readonly chatId?: string;
  /** Recognized Telegram chat type associated with the message, when returned. */
  readonly chatType?: TelegramChatType;
  /** Telegram's raw JSON response. */
  readonly raw: unknown;
}

/**
 * `sendMessage` fields that show a group or supergroup response to only one
 * member, as an ephemeral message.
 */
export interface TelegramEphemeralMessageParameters {
  /** Callback query that grants this ephemeral response's 15-second delivery window. */
  readonly callback_query_id?: string;
  /** Telegram user id that may view this group or supergroup response. */
  readonly receiver_user_id: number | string;
}

/**
 * Body for Telegram's `sendMessage`. Only `text` is required; the remaining snake_case fields are
 * forwarded to Telegram unchanged.
 */
export interface TelegramMessageBody {
  readonly disable_notification?: boolean;
  /** Delivers this group or supergroup response only to one member. */
  readonly ephemeral_message_parameters?: TelegramEphemeralMessageParameters;
  readonly link_preview_options?: Readonly<Record<string, unknown>>;
  readonly message_thread_id?: number;
  readonly protect_content?: boolean;
  readonly reply_markup?: Readonly<Record<string, unknown>>;
  readonly reply_parameters?: Readonly<Record<string, unknown>>;
  readonly text: string;
}

export const TELEGRAM_MESSAGE_TEXT_MAX_LENGTH = 4096;

/** Builds a continuation token for a chat, optionally scoped to a topic or explicit proactive conversation. */
export function telegramContinuationToken(input: {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly messageThreadId?: number;
}): string {
  const thread = input.messageThreadId === undefined ? "" : String(input.messageThreadId);
  const conversation = input.conversationId === undefined ? "" : String(input.conversationId);
  return `${String(input.chatId)}:${thread}:${conversation}`;
}

export async function resolveTelegramBotToken(token?: TelegramBotToken): Promise<string> {
  const source = token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!source) throw new Error("TELEGRAM_BOT_TOKEN is required.");
  const value = typeof source === "function" ? await source() : source;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("TELEGRAM_BOT_TOKEN is required.");
  }
  return value;
}

export async function callTelegramApi(input: {
  readonly apiBaseUrl?: string;
  readonly body?: JsonObject;
  readonly botToken?: TelegramBotToken;
  readonly fetch?: TelegramFetch;
  readonly method: string;
}): Promise<TelegramApiResponse> {
  const apiFetch = input.fetch ?? fetch;
  const token = await resolveTelegramBotToken(input.botToken);
  const init: RequestInit = {
    headers: { "content-type": "application/json; charset=utf-8" },
    method: "POST",
  };
  if (input.body !== undefined) {
    init.body = JSON.stringify(parseJsonObject(input.body));
  }

  const response = await apiFetch(
    `${input.apiBaseUrl ?? "https://api.telegram.org"}/bot${token}/${encodeURIComponent(
      input.method,
    )}`,
    init,
  );
  return {
    body: await parseResponseBody(response),
    ok: response.ok,
    status: response.status,
  };
}

export async function sendTelegramMessage(
  input: TelegramApiOptions & {
    readonly body: TelegramMessageBody;
    readonly chatId: number | string;
  },
): Promise<TelegramMessageResult> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: normalizeTelegramMessageBody(input.body, input.chatId),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendMessage",
  });
  if (!response.ok) {
    throw new Error(
      `Telegram sendMessage failed with HTTP ${response.status}: ${formatTelegramErrorBody(response.body)}`,
    );
  }
  return toTelegramMessageResult(response.body);
}

export async function sendTelegramChatAction(
  input: TelegramApiOptions & {
    readonly action: string;
    readonly chatId: number | string;
    readonly messageThreadId?: number;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      action: input.action,
      chat_id: input.chatId,
      message_thread_id: input.messageThreadId,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendChatAction",
  });
}

export async function answerTelegramCallbackQuery(
  input: TelegramApiOptions & {
    readonly callbackQueryId: string;
    readonly showAlert?: boolean;
    readonly text?: string;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      callback_query_id: input.callbackQueryId,
      show_alert: input.showAlert,
      text: input.text,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "answerCallbackQuery",
  });
}

export async function editTelegramMessageText(
  input: TelegramApiOptions & {
    readonly chatId: number | string;
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
    readonly text: string;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      chat_id: input.chatId,
      message_id: Number(input.messageId),
      reply_markup: input.replyMarkup,
      text: input.text,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "editMessageText",
  });
}

export async function editTelegramMessageReplyMarkup(
  input: TelegramApiOptions & {
    readonly chatId: number | string;
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: parseJsonObject({
      chat_id: input.chatId,
      message_id: Number(input.messageId),
      reply_markup: input.replyMarkup,
    }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "editMessageReplyMarkup",
  });
}

export async function getTelegramFile(
  input: TelegramApiOptions & {
    readonly fileId: string;
  },
): Promise<{ readonly filePath: string; readonly raw: unknown }> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: { file_id: input.fileId },
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "getFile",
  });
  if (!response.ok) {
    throw new Error(`Telegram getFile failed with HTTP ${response.status}.`);
  }
  const body = isObject(response.body) ? response.body : {};
  const result = isObject(body.result) ? body.result : {};
  if (typeof result.file_path !== "string" || result.file_path.length === 0) {
    throw new Error("Telegram getFile response did not include result.file_path.");
  }
  return { filePath: result.file_path, raw: response.body };
}

const TELEGRAM_FILE_FETCH_TIMEOUT_MS = 30_000;

export async function downloadTelegramFile(
  input: TelegramApiOptions & {
    readonly filePath: string;
  },
): Promise<Response> {
  const encodedPath = encodeTelegramFilePath(input.filePath);
  const apiFetch = input.fetch ?? fetch;
  const token = await resolveTelegramBotToken(input.credentials?.botToken);
  return apiFetch(
    `${input.fileBaseUrl ?? input.apiBaseUrl ?? "https://api.telegram.org"}/file/bot${token}/${encodedPath}`,
    {
      redirect: "error",
      signal: AbortSignal.timeout(TELEGRAM_FILE_FETCH_TIMEOUT_MS),
    },
  );
}

function encodeTelegramFilePath(filePath: string): string {
  if (
    filePath.length === 0 ||
    filePath.includes("\\") ||
    filePath.includes("?") ||
    filePath.includes("#") ||
    filePath.includes("\0")
  ) {
    throw new Error("Telegram file_path is invalid.");
  }
  const segments = filePath.split("/");
  const encoded: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error("Telegram file_path is invalid.");
    }
    encoded.push(encodeURIComponent(segment));
  }
  return encoded.join("/");
}

export function splitTelegramMessageText(text: string): readonly string[] {
  return splitMessageText(text, TELEGRAM_MESSAGE_TEXT_MAX_LENGTH);
}

function normalizeTelegramMessageBody(
  body: TelegramMessageBody,
  chatId: number | string,
): JsonObject {
  return parseJsonObject({
    ...body,
    chat_id: chatId,
  });
}

function toTelegramMessageResult(body: unknown): TelegramMessageResult {
  const raw = isObject(body) ? body : {};
  const result = isObject(raw.result) ? raw.result : {};
  const chat = isObject(result.chat) ? result.chat : {};
  return {
    chatId:
      typeof chat.id === "number" || typeof chat.id === "string" ? String(chat.id) : undefined,
    chatType: parseTelegramChatType(chat.type) ?? undefined,
    id:
      typeof result.message_id === "number" || typeof result.message_id === "string"
        ? String(result.message_id)
        : "",
    raw: body,
  };
}

function formatTelegramErrorBody(body: unknown): string {
  if (typeof body === "string") return body;
  if (body !== null && typeof body === "object") {
    const description = (body as { description?: unknown }).description;
    if (typeof description === "string" && description.length > 0) return description;
  }
  try {
    const text = JSON.stringify(body);
    return text === undefined || text.length === 0 ? "empty response body" : text;
  } catch {
    return "unserializable response body";
  }
}
