import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type {
  SlackActionRequestOptions,
  SlackCustomEventRequestOptions,
  SlackShortcutRequestOptions,
  SlackSignRequestOptions,
  SlackSimulatedChannelInput,
  SlackSimulatedChannelKind,
  SlackSimulatedFileInput,
  SlackSimulatedMessageInput,
  SlackSimulatedUserInput,
  SlackSimulatorSeed,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
} from "#channels/slack/testing/types.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";

const STRUCTURED_FORM_FIELDS: ReadonlySet<string> = new Set([
  "attachments",
  "blocks",
  "files",
  "metadata",
  "view",
]);

const VALID_CHANNEL_KINDS: ReadonlySet<string> = new Set(["public", "private", "im", "mpim"]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Computes Slack's `v0=<hmac-sha256>` signature header for a raw request body and epoch timestamp. */
export function signSlackWebhookBody(
  signingSecret: string,
  timestampSeconds: number | string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", signingSecret)
    .update(`v0:${timestampSeconds}:${rawBody}`)
    .digest("hex");
  return `v0=${digest}`;
}

export function bearerTokenMatches(
  authorization: string | undefined,
  expectedToken: string,
): boolean {
  if (authorization === undefined) return false;
  const expected = `Bearer ${expectedToken}`;
  const providedBytes = Buffer.from(authorization, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (providedBytes.byteLength !== expectedBytes.byteLength) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

export function compareSlackTs(left: string, right: string): number {
  const leftParts = parseSlackTs(left);
  const rightParts = parseSlackTs(right);
  if (leftParts === undefined || rightParts === undefined) {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (leftParts.seconds !== rightParts.seconds) {
    return leftParts.seconds - rightParts.seconds;
  }
  return leftParts.micros - rightParts.micros;
}

export function parseSlackTs(
  ts: string,
): { readonly seconds: number; readonly micros: number } | undefined {
  const dot = ts.indexOf(".");
  if (dot <= 0 || dot === ts.length - 1) return undefined;
  const seconds = Number.parseInt(ts.slice(0, dot), 10);
  const micros = Number.parseInt(ts.slice(dot + 1), 10);
  if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(micros)) return undefined;
  return { micros, seconds };
}

export function decodeSlackRequestPayload(
  contentType: string | null,
  rawBody: string,
): Record<string, unknown> {
  if (rawBody.trim().length === 0) return {};
  const lower = contentType?.toLowerCase() ?? "";
  if (lower.includes("application/json")) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (lower.includes("application/x-www-form-urlencoded") || !rawBody.trim().startsWith("{")) {
    const record: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(rawBody)) {
      if (STRUCTURED_FORM_FIELDS.has(key)) {
        try {
          record[key] = JSON.parse(value);
          continue;
        } catch {
          record[key] = value;
          continue;
        }
      }
      record[key] = value;
    }
    return record;
  }
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function buildSignedSlackRequest(
  signingSecret: string,
  options: SlackSignRequestOptions,
): Request {
  const timestamp = String(options.timestampSeconds ?? Math.floor(Date.now() / 1_000));
  const signature = signSlackWebhookBody(signingSecret, timestamp, options.body);
  const headers = new Headers(options.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", options.contentType ?? "application/json");
  }
  headers.set("x-slack-request-timestamp", timestamp);
  headers.set("x-slack-signature", signature);
  return new Request(options.url, {
    body: options.body,
    headers,
    method: "POST",
  });
}

export interface SlackEnvelopeIdentity {
  readonly appId: string;
  readonly botUserId: string;
  readonly teamId: string;
}

export function slackEventChannelType(
  kind: SlackSimulatedChannelKind,
): "channel" | "group" | "im" | "mpim" {
  switch (kind) {
    case "private":
      return "group";
    case "im":
      return "im";
    case "mpim":
      return "mpim";
    case "public":
      return "channel";
  }
}

export function buildMessageEventEnvelope(
  identity: SlackEnvelopeIdentity,
  input: {
    readonly attachments?: readonly Record<string, unknown>[];
    readonly blocks?: readonly BlockKitBlock[];
    readonly botId?: string;
    readonly channelId: string;
    readonly channelKind: SlackSimulatedChannelKind;
    readonly editedTs?: string;
    readonly eventId?: string;
    readonly eventTime: number;
    readonly files?: readonly Record<string, unknown>[];
    readonly mention: boolean;
    readonly previousText?: string;
    readonly subtype?: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly ts: string;
    readonly userId: string;
  },
): Record<string, unknown> {
  const eventId = input.eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`;
  const authorizations = [
    {
      is_bot: true,
      is_enterprise_install: false,
      team_id: identity.teamId,
      user_id: identity.botUserId,
    },
  ];
  const channelType = slackEventChannelType(input.channelKind);

  if (input.editedTs !== undefined) {
    return {
      api_app_id: identity.appId,
      authorizations,
      event: {
        channel: input.channelId,
        channel_type: channelType,
        event_ts: input.ts,
        message: {
          edited: { ts: input.ts, user: input.userId },
          text: input.text,
          ...(input.threadTs !== undefined &&
            input.threadTs !== input.editedTs && { thread_ts: input.threadTs }),
          ts: input.editedTs,
          type: "message",
          user: input.userId,
        },
        previous_message: {
          text: input.previousText ?? "",
          ...(input.threadTs !== undefined &&
            input.threadTs !== input.editedTs && { thread_ts: input.threadTs }),
          ts: input.editedTs,
          type: "message",
          user: input.userId,
        },
        subtype: "message_changed",
        ts: input.ts,
        type: "message",
      },
      event_id: eventId,
      event_time: input.eventTime,
      team_id: identity.teamId,
      type: "event_callback",
    };
  }

  const event: Record<string, unknown> = {
    channel: input.channelId,
    event_ts: input.ts,
    team: identity.teamId,
    text: input.text,
    ts: input.ts,
    type: input.mention ? "app_mention" : "message",
    user: input.userId,
  };
  if (!input.mention) {
    event.channel_type = channelType;
  }
  if (input.botId !== undefined) {
    event.bot_id = input.botId;
  }
  if (input.subtype !== undefined) {
    event.subtype = input.subtype;
  }
  if (input.blocks !== undefined) {
    event.blocks = input.blocks;
  }
  if (input.attachments !== undefined) {
    event.attachments = input.attachments;
  }
  if (input.threadTs !== undefined && input.threadTs !== input.ts) {
    event.thread_ts = input.threadTs;
  }
  if (input.files !== undefined && input.files.length > 0) {
    event.files = input.files;
    if (input.subtype === undefined && !input.mention) {
      event.subtype = "file_share";
    }
  }

  return {
    api_app_id: identity.appId,
    authorizations,
    event,
    event_id: eventId,
    event_time: input.eventTime,
    team_id: identity.teamId,
    type: "event_callback",
  };
}

export function buildBlockActionsBody(
  identity: SlackEnvelopeIdentity,
  options: SlackActionRequestOptions,
  user: { readonly id: string; readonly name: string },
  responseUrl: string,
): string {
  const container: Record<string, unknown> = {
    channel_id: options.action.channelId,
    is_ephemeral: options.action.isEphemeral,
    message_ts: options.action.messageTs,
    type: "message",
  };
  if (options.action.threadTs !== undefined) {
    container.thread_ts = options.action.threadTs;
  }

  const payload: Record<string, unknown> = {
    actions: [options.action.payload],
    api_app_id: identity.appId,
    channel: { id: options.action.channelId },
    container,
    response_url: responseUrl,
    team: { id: identity.teamId },
    trigger_id: options.triggerId ?? `trig_${randomBytes(6).toString("hex")}`,
    type: "block_actions",
    user: { id: user.id, name: user.name, team_id: identity.teamId, username: user.name },
  };
  if (!options.action.isEphemeral) {
    payload.message = {
      blocks: options.action.messageBlocks,
      ...(options.action.threadTs !== undefined && { thread_ts: options.action.threadTs }),
      ts: options.action.messageTs,
    };
  }
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

export function buildViewSubmissionBody(
  identity: SlackEnvelopeIdentity,
  options: SlackViewSubmissionRequestOptions,
  user: { readonly id: string; readonly name: string },
): string {
  const payload = {
    api_app_id: identity.appId,
    team: { id: identity.teamId },
    type: "view_submission",
    user: { id: user.id, name: user.name, team_id: identity.teamId, username: user.name },
    view: {
      callback_id: options.callbackId,
      id: options.viewId ?? `V0SIM${randomBytes(4).toString("hex").toUpperCase()}`,
      private_metadata: options.privateMetadata ?? "",
      state: { values: options.stateValues ?? {} },
      type: "modal",
    },
  };
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

export function buildViewClosedBody(
  identity: SlackEnvelopeIdentity,
  options: SlackViewClosedRequestOptions,
  user: { readonly id: string; readonly name: string },
): string {
  const payload = {
    api_app_id: identity.appId,
    is_cleared: options.isCleared ?? false,
    team: { id: identity.teamId },
    type: "view_closed",
    user: { id: user.id, name: user.name, team_id: identity.teamId, username: user.name },
    view: {
      callback_id: options.callbackId,
      id: options.viewId ?? `V0SIM${randomBytes(4).toString("hex").toUpperCase()}`,
      private_metadata: options.privateMetadata ?? "",
      type: "modal",
    },
  };
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

export function buildSlashCommandBody(
  identity: SlackEnvelopeIdentity,
  options: SlackSlashCommandRequestOptions,
  user: { readonly id: string; readonly name: string },
  channel: { readonly id: string; readonly name: string },
  responseUrl: string,
): string {
  return new URLSearchParams({
    api_app_id: identity.appId,
    channel_id: channel.id,
    channel_name: options.channelName ?? channel.name,
    command: options.command,
    response_url: responseUrl,
    team_id: identity.teamId,
    text: options.text ?? "",
    trigger_id: options.triggerId ?? `trig_${randomBytes(6).toString("hex")}`,
    user_id: user.id,
    user_name: user.name,
  }).toString();
}

export function buildShortcutBody(
  identity: SlackEnvelopeIdentity,
  options: SlackShortcutRequestOptions,
  user: { readonly id: string; readonly name: string },
  channel: { readonly id: string; readonly name: string } | undefined,
): string {
  const kind = options.type ?? (options.messageTs !== undefined ? "message_action" : "shortcut");
  const payload: Record<string, unknown> = {
    api_app_id: identity.appId,
    callback_id: options.callbackId,
    team: { id: identity.teamId },
    trigger_id: options.triggerId ?? `trig_${randomBytes(6).toString("hex")}`,
    type: kind,
    user: { id: user.id, name: user.name, team_id: identity.teamId, username: user.name },
  };
  if (channel !== undefined) {
    payload.channel = { id: channel.id, name: channel.name };
  }
  if (options.messageTs !== undefined) {
    payload.message_ts = options.messageTs;
    payload.message = {
      text: options.messageText ?? "",
      ts: options.messageTs,
      type: "message",
      user: user.id,
    };
  }
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

export function buildStopEventEnvelope(
  identity: SlackEnvelopeIdentity,
  options: SlackStopRequestOptions,
  ts: string,
  eventTime: number,
  userId: string,
): Record<string, unknown> {
  const event: Record<string, unknown> = {
    channel: options.channelId,
    event_ts: ts,
    type: "agent_session_stopped",
    user: userId,
  };
  if (options.threadTs !== undefined) {
    event.thread_ts = options.threadTs;
  }
  if (options.streamingMessageTs !== undefined) {
    event.streaming_message_ts = [...options.streamingMessageTs];
  }
  return {
    api_app_id: identity.appId,
    authorizations: [
      {
        is_bot: true,
        is_enterprise_install: false,
        team_id: identity.teamId,
        user_id: identity.botUserId,
      },
    ],
    event,
    event_id: options.eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`,
    event_time: eventTime,
    team_id: identity.teamId,
    type: "event_callback",
  };
}

export function buildCustomEventEnvelope(
  identity: SlackEnvelopeIdentity,
  options: SlackCustomEventRequestOptions,
  eventTime: number,
): Record<string, unknown> {
  return {
    api_app_id: identity.appId,
    authorizations: [
      {
        is_bot: true,
        is_enterprise_install: false,
        team_id: identity.teamId,
        user_id: identity.botUserId,
      },
    ],
    event: options.event,
    event_id: options.eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`,
    event_time: eventTime,
    team_id: identity.teamId,
    type: "event_callback",
  };
}

export function decodeFileBytes(input: SlackSimulatedFileInput): Uint8Array {
  if (input.bytesBase64 !== undefined) {
    const cleaned = input.bytesBase64.replace(/\s+/gu, "");
    if (cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
      throw new TypeError(`Invalid base64 payload for file ${input.name}.`);
    }
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  if (input.bytes instanceof Uint8Array) {
    return new Uint8Array(input.bytes);
  }
  if (typeof input.bytes === "string") {
    return new Uint8Array(Buffer.from(input.bytes, "utf8"));
  }
  throw new TypeError(`File ${input.name} must provide bytes or bytesBase64.`);
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new TypeError(`${field} must be a string.`);
  return value;
}

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new TypeError(`${field} must be a boolean.`);
  return value;
}

function parseSeedFile(raw: unknown, path: string): SlackSimulatedFileInput {
  if (!isObject(raw)) throw new TypeError(`${path} must be an object.`);
  const name = readNonEmptyString(raw.name);
  if (name === undefined) throw new TypeError(`${path}.name must be a non-empty string.`);
  const bytesBase64 = readOptionalString(raw.bytesBase64, `${path}.bytesBase64`);
  const bytes =
    raw.bytes === undefined ? undefined : readOptionalString(raw.bytes, `${path}.bytes`);
  if (bytesBase64 === undefined && bytes === undefined) {
    throw new TypeError(`${path} must supply either bytes (UTF-8 string) or bytesBase64.`);
  }
  const input: SlackSimulatedFileInput = {
    ...(readOptionalString(raw.altText, `${path}.altText`) !== undefined && {
      altText: raw.altText as string,
    }),
    ...(bytes !== undefined && { bytes }),
    ...(bytesBase64 !== undefined && { bytesBase64 }),
    ...(readOptionalString(raw.channelId, `${path}.channelId`) !== undefined && {
      channelId: raw.channelId as string,
    }),
    ...(readOptionalString(raw.id, `${path}.id`) !== undefined && { id: raw.id as string }),
    ...(readOptionalString(raw.mediaType, `${path}.mediaType`) !== undefined && {
      mediaType: raw.mediaType as string,
    }),
    name,
    ...(readOptionalString(raw.threadTs, `${path}.threadTs`) !== undefined && {
      threadTs: raw.threadTs as string,
    }),
    ...(readOptionalString(raw.title, `${path}.title`) !== undefined && {
      title: raw.title as string,
    }),
  };
  decodeFileBytes(input);
  return input;
}

export function parseControlSeed(
  raw: unknown,
):
  | { readonly ok: true; readonly value: SlackSimulatorSeed }
  | { readonly ok: false; readonly error: string } {
  try {
    if (!isObject(raw)) throw new TypeError("Seed payload must be a JSON object.");
    const users: SlackSimulatedUserInput[] = [];
    if (raw.users !== undefined) {
      if (!Array.isArray(raw.users)) throw new TypeError("users must be an array.");
      for (let i = 0; i < raw.users.length; i += 1) {
        const entry = raw.users[i];
        if (!isObject(entry)) throw new TypeError(`users[${i}] must be an object.`);
        const id = readNonEmptyString(entry.id);
        if (id === undefined) throw new TypeError(`users[${i}].id must be a non-empty string.`);
        users.push({
          ...(readOptionalBoolean(entry.deleted, `users[${i}].deleted`) !== undefined && {
            deleted: entry.deleted as boolean,
          }),
          ...(readOptionalString(entry.displayName, `users[${i}].displayName`) !== undefined && {
            displayName: entry.displayName as string,
          }),
          ...(readOptionalString(entry.email, `users[${i}].email`) !== undefined && {
            email: entry.email as string,
          }),
          id,
          ...(readOptionalBoolean(entry.isBot, `users[${i}].isBot`) !== undefined && {
            isBot: entry.isBot as boolean,
          }),
          ...(readOptionalBoolean(entry.isRestricted, `users[${i}].isRestricted`) !== undefined && {
            isRestricted: entry.isRestricted as boolean,
          }),
          ...(readOptionalBoolean(entry.isUltraRestricted, `users[${i}].isUltraRestricted`) !==
            undefined && { isUltraRestricted: entry.isUltraRestricted as boolean }),
          ...(readOptionalString(entry.name, `users[${i}].name`) !== undefined && {
            name: entry.name as string,
          }),
          ...(readOptionalString(entry.realName, `users[${i}].realName`) !== undefined && {
            realName: entry.realName as string,
          }),
          ...(readOptionalString(entry.teamId, `users[${i}].teamId`) !== undefined && {
            teamId: entry.teamId as string,
          }),
        });
      }
    }

    const channels: SlackSimulatedChannelInput[] = [];
    if (raw.channels !== undefined) {
      if (!Array.isArray(raw.channels)) throw new TypeError("channels must be an array.");
      for (let i = 0; i < raw.channels.length; i += 1) {
        const entry = raw.channels[i];
        if (!isObject(entry)) throw new TypeError(`channels[${i}] must be an object.`);
        const id = readNonEmptyString(entry.id);
        if (id === undefined) throw new TypeError(`channels[${i}].id must be a non-empty string.`);
        const kindRaw = readOptionalString(entry.kind, `channels[${i}].kind`);
        if (kindRaw !== undefined && !VALID_CHANNEL_KINDS.has(kindRaw)) {
          throw new TypeError(`channels[${i}].kind must be public, private, im, or mpim.`);
        }
        channels.push({
          ...(readOptionalBoolean(entry.codeChannel, `channels[${i}].codeChannel`) !==
            undefined && { codeChannel: entry.codeChannel as boolean }),
          ...(readOptionalString(entry.dmUserId, `channels[${i}].dmUserId`) !== undefined && {
            dmUserId: entry.dmUserId as string,
          }),
          id,
          ...(readOptionalBoolean(entry.isArchived, `channels[${i}].isArchived`) !== undefined && {
            isArchived: entry.isArchived as boolean,
          }),
          ...(readOptionalBoolean(entry.isExtShared, `channels[${i}].isExtShared`) !==
            undefined && { isExtShared: entry.isExtShared as boolean }),
          ...(readOptionalBoolean(entry.isPendingExtShared, `channels[${i}].isPendingExtShared`) !==
            undefined && { isPendingExtShared: entry.isPendingExtShared as boolean }),
          ...(readOptionalBoolean(entry.isShared, `channels[${i}].isShared`) !== undefined && {
            isShared: entry.isShared as boolean,
          }),
          ...(kindRaw !== undefined && { kind: kindRaw as SlackSimulatedChannelKind }),
          ...(readOptionalString(entry.name, `channels[${i}].name`) !== undefined && {
            name: entry.name as string,
          }),
          ...(readOptionalString(entry.teamId, `channels[${i}].teamId`) !== undefined && {
            teamId: entry.teamId as string,
          }),
        });
      }
    }

    const files: SlackSimulatedFileInput[] = [];
    if (raw.files !== undefined) {
      if (!Array.isArray(raw.files)) throw new TypeError("files must be an array.");
      for (let i = 0; i < raw.files.length; i += 1) {
        files.push(parseSeedFile(raw.files[i], `files[${i}]`));
      }
    }

    const messages: SlackSimulatedMessageInput[] = [];
    if (raw.messages !== undefined) {
      if (!Array.isArray(raw.messages)) throw new TypeError("messages must be an array.");
      for (let i = 0; i < raw.messages.length; i += 1) {
        const entry = raw.messages[i];
        if (!isObject(entry)) throw new TypeError(`messages[${i}] must be an object.`);
        const channelId = readNonEmptyString(entry.channelId);
        if (channelId === undefined) {
          throw new TypeError(`messages[${i}].channelId must be a non-empty string.`);
        }
        let messageFiles: SlackSimulatedFileInput[] | undefined;
        if (entry.files !== undefined) {
          if (!Array.isArray(entry.files)) {
            throw new TypeError(`messages[${i}].files must be an array.`);
          }
          messageFiles = entry.files.map((item, j) =>
            parseSeedFile(item, `messages[${i}].files[${j}]`),
          );
        }
        let blocks: BlockKitBlock[] | undefined;
        if (entry.blocks !== undefined) {
          if (!Array.isArray(entry.blocks) || !entry.blocks.every(isObject)) {
            throw new TypeError(`messages[${i}].blocks must be an array of objects.`);
          }
          blocks = entry.blocks as BlockKitBlock[];
        }
        messages.push({
          ...(blocks !== undefined && { blocks }),
          ...(readOptionalString(entry.botId, `messages[${i}].botId`) !== undefined && {
            botId: entry.botId as string,
          }),
          channelId,
          ...(readOptionalString(entry.ephemeralUserId, `messages[${i}].ephemeralUserId`) !==
            undefined && { ephemeralUserId: entry.ephemeralUserId as string }),
          ...(messageFiles !== undefined && { files: messageFiles }),
          ...(readOptionalString(entry.markdownText, `messages[${i}].markdownText`) !==
            undefined && { markdownText: entry.markdownText as string }),
          ...(readOptionalString(entry.text, `messages[${i}].text`) !== undefined && {
            text: entry.text as string,
          }),
          ...(readOptionalString(entry.threadTs, `messages[${i}].threadTs`) !== undefined && {
            threadTs: entry.threadTs as string,
          }),
          ...(readOptionalString(entry.ts, `messages[${i}].ts`) !== undefined && {
            ts: entry.ts as string,
          }),
          ...(readOptionalString(entry.userId, `messages[${i}].userId`) !== undefined && {
            userId: entry.userId as string,
          }),
          ...(readOptionalString(entry.username, `messages[${i}].username`) !== undefined && {
            username: entry.username as string,
          }),
        });
      }
    }

    return { ok: true, value: { channels, files, messages, users } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
