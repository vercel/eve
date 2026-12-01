import { splitMessageText } from "#public/channels/shared/chunking.js";
import { parseJsonBody } from "#public/channels/shared/http.js";
import { asIdString, asRecord, asString } from "#public/channels/shared/json.js";
import { resolveSecret, type SecretProvider } from "#public/channels/shared/verify.js";
import { parseTelegramChatType, type TelegramChatType } from "#public/channels/telegram/inbound.js";
import type {
  TelegramWebhookSecretToken,
  TelegramWebhookVerifier,
} from "#public/channels/telegram/verify.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

/** Telegram bot token, materialized directly or from an async secret provider. */
export type TelegramBotToken = SecretProvider;

/** Fetch implementation override for tests or non-standard runtimes. */
export type TelegramFetch = typeof fetch;

/** Credentials for the Telegram channel and its API. */
export interface TelegramChannelCredentials {
  readonly botToken?: TelegramBotToken;
  readonly webhookSecretToken?: TelegramWebhookSecretToken;
  readonly webhookVerifier?: TelegramWebhookVerifier;
}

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

/** `sendMessage` fields that show a group or supergroup response to only one member, as an ephemeral message. */
export interface TelegramEphemeralMessageParameters {
  /** Callback query that grants this ephemeral response's 15-second delivery window. */
  readonly callback_query_id?: string;
  /** Telegram user id that may view this group or supergroup response. */
  readonly receiver_user_id: number | string;
}

/** Body for Telegram's `sendMessage`. Only `text` is required; the remaining snake_case fields are forwarded to Telegram unchanged. */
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

/**
 * Builds the channel-local continuation token.
 *
 * Private chats use only `chatId`; group and forum-topic sessions add
 * `messageThreadId` and `conversationId` so multiple bot conversations in the
 * same chat do not collapse into one session.
 */
export function telegramContinuationToken(input: {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly messageThreadId?: number;
}): string {
  return `${String(input.chatId)}:${input.messageThreadId ?? ""}:${input.conversationId ?? ""}`;
}

export async function resolveTelegramBotToken(token?: TelegramBotToken): Promise<string> {
  return resolveSecret(token, "TELEGRAM_BOT_TOKEN");
}

export async function callTelegramApi(input: {
  readonly apiBaseUrl?: string;
  readonly body?: JsonObject;
  readonly botToken?: TelegramBotToken;
  readonly fetch?: TelegramFetch;
  readonly method: string;
}): Promise<TelegramApiResponse> {
  const token = await resolveTelegramBotToken(input.botToken);
  const response = await (input.fetch ?? fetch)(
    `${input.apiBaseUrl ?? "https://api.telegram.org"}/bot${token}/${encodeURIComponent(input.method)}`,
    {
      ...(input.body !== undefined && { body: JSON.stringify(parseJsonObject(input.body)) }),
      headers: { "content-type": "application/json; charset=utf-8" },
      method: "POST",
    },
  );
  return {
    body: (await parseJsonBody(response)) ?? null,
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
    body: parseJsonObject({ ...input.body, chat_id: input.chatId }),
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendMessage",
  });
  if (!response.ok) {
    const desc = asString(asRecord(response.body)?.description);
    const detail =
      typeof response.body === "string"
        ? response.body
        : desc || JSON.stringify(response.body) || "empty response body";
    throw new Error(`Telegram sendMessage failed with HTTP ${response.status}: ${detail}`);
  }
  const result = asRecord(asRecord(response.body)?.result);
  const chat = asRecord(result?.chat);
  return {
    chatId: asIdString(chat?.id),
    chatType: parseTelegramChatType(chat?.type) ?? undefined,
    id: asIdString(result?.message_id) ?? "",
    raw: response.body,
  };
}

export async function getTelegramFile(
  input: TelegramApiOptions & { readonly fileId: string },
): Promise<{ readonly filePath: string; readonly raw: unknown }> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    body: { file_id: input.fileId },
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "getFile",
  });
  if (!response.ok) throw new Error(`Telegram getFile failed with HTTP ${response.status}.`);
  const filePath = asString(asRecord(asRecord(response.body)?.result)?.file_path);
  if (!filePath) throw new Error("Telegram getFile response did not include result.file_path.");
  return { filePath, raw: response.body };
}

export async function downloadTelegramFile(
  input: TelegramApiOptions & { readonly filePath: string },
): Promise<Response> {
  const token = await resolveTelegramBotToken(input.credentials?.botToken);
  return (input.fetch ?? fetch)(
    `${input.fileBaseUrl ?? input.apiBaseUrl ?? "https://api.telegram.org"}/file/bot${token}/${input.filePath}`,
  );
}

export function splitTelegramMessageText(text: string): readonly string[] {
  return splitMessageText(text, TELEGRAM_MESSAGE_TEXT_MAX_LENGTH);
}

export function sendTelegramChatAction(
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

export function editTelegramMessageText(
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
