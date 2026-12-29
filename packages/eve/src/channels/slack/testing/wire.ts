import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type {
  SlackActionRequestOptions,
  SlackCustomEventRequestOptions,
  SlackMessageRequestOptions,
  SlackShortcutRequestOptions,
  SlackSignRequestOptions,
  SlackSimulatedChannelKind,
  SlackSimulatedFileInput,
  SlackSimulatorSeed,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
} from "#channels/slack/testing/types.js";
import { isObject } from "#shared/guards.js";

const STRUCTURED_FORM_FIELDS: ReadonlySet<string> = new Set([
  "attachments",
  "blocks",
  "files",
  "loading_messages",
  "metadata",
  "view",
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

const RecordSchema = z.record(z.string(), z.unknown());
const HeadersSchema = z.record(z.string(), z.string());
const BlockSchema = z.record(z.string(), z.unknown());

const ControlFileSchema = z
  .object({
    altText: z.string().optional(),
    bytes: z.string().optional(),
    bytesBase64: z.string().optional(),
    channelId: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    mediaType: z.string().min(1).optional(),
    name: z.string().min(1),
    threadTs: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
  })
  .refine((value) => value.bytes !== undefined || value.bytesBase64 !== undefined, {
    message: "File must provide bytes (UTF-8 string) or bytesBase64.",
  })
  .refine(
    (value) => {
      if (value.bytesBase64 === undefined) return true;
      const cleaned = value.bytesBase64.replace(/\s+/gu, "");
      return cleaned.length % 4 === 0 && BASE64_PATTERN.test(cleaned);
    },
    { message: "Invalid base64 payload." },
  );

const ControlSeedSchema = z.object({
  channels: z
    .array(
      z.object({
        codeChannel: z.boolean().optional(),
        dmUserId: z.string().min(1).optional(),
        id: z.string().min(1),
        isArchived: z.boolean().optional(),
        isExtShared: z.boolean().optional(),
        isPendingExtShared: z.boolean().optional(),
        isShared: z.boolean().optional(),
        kind: z.enum(["public", "private", "im", "mpim"]).optional(),
        name: z.string().min(1).optional(),
        teamId: z.string().min(1).optional(),
      }),
    )
    .optional(),
  files: z.array(ControlFileSchema).optional(),
  messages: z
    .array(
      z.object({
        attachments: z.array(RecordSchema).optional(),
        blocks: z.array(BlockSchema).optional(),
        botId: z.string().min(1).optional(),
        channelId: z.string().min(1),
        ephemeralUserId: z.string().min(1).optional(),
        files: z.array(ControlFileSchema).optional(),
        markdownText: z.string().optional(),
        text: z.string().optional(),
        threadTs: z.string().min(1).optional(),
        ts: z.string().min(1).optional(),
        userId: z.string().min(1).optional(),
        username: z.string().min(1).optional(),
      }),
    )
    .optional(),
  users: z
    .array(
      z.object({
        deleted: z.boolean().optional(),
        displayName: z.string().optional(),
        email: z.string().optional(),
        id: z.string().min(1),
        isBot: z.boolean().optional(),
        isRestricted: z.boolean().optional(),
        isUltraRestricted: z.boolean().optional(),
        name: z.string().optional(),
        realName: z.string().optional(),
        teamId: z.string().min(1).optional(),
      }),
    )
    .optional(),
});

const ControlActionObjectSchema = z.object({
  actionId: z.string().min(1),
  blockId: z.string().min(1).optional(),
  channelId: z.string().min(1),
  ephemeralUserId: z.string().min(1).optional(),
  isEphemeral: z.boolean(),
  label: z.string().min(1),
  messageBlocks: z.array(BlockSchema),
  messageTs: z.string().min(1),
  payload: RecordSchema,
  threadTs: z.string().min(1).optional(),
  type: z.enum(["button", "static_select", "radio_buttons"]),
  value: z.string().optional(),
});

const DeliverBaseFields = {
  forward: z.boolean().optional(),
  headers: HeadersSchema.optional(),
  url: z.string().url().optional(),
};

const ControlDeliverSchema = z.discriminatedUnion("kind", [
  z.object({
    ...DeliverBaseFields,
    actionToken: z.string().min(1).optional(),
    attachments: z.array(RecordSchema).optional(),
    blocks: z.array(BlockSchema).optional(),
    botId: z.string().min(1).optional(),
    channelId: z.string().min(1).optional(),
    codeChannel: z.boolean().optional(),
    dm: z.boolean().optional(),
    editedTs: z.string().min(1).optional(),
    eventId: z.string().min(1).optional(),
    files: z.array(ControlFileSchema).optional(),
    kind: z.literal("message"),
    mention: z.boolean().optional(),
    previousText: z.string().optional(),
    seed: z.boolean().optional(),
    subtype: z.string().min(1).optional(),
    text: z.string(),
    threadTs: z.string().min(1).optional(),
    ts: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    action: ControlActionObjectSchema,
    kind: z.literal("action"),
    responseUrl: z.string().url().optional(),
    triggerId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    callbackId: z.string().min(1),
    kind: z.literal("view_submission"),
    privateMetadata: z.string().optional(),
    stateValues: z.record(z.string(), z.record(z.string(), RecordSchema)).optional(),
    userId: z.string().min(1).optional(),
    viewId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    callbackId: z.string().min(1),
    isCleared: z.boolean().optional(),
    kind: z.literal("view_closed"),
    privateMetadata: z.string().optional(),
    userId: z.string().min(1).optional(),
    viewId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    channelId: z.string().min(1).optional(),
    channelName: z.string().min(1).optional(),
    command: z.string().min(1),
    kind: z.literal("slash_command"),
    responseUrl: z.string().url().optional(),
    text: z.string().optional(),
    triggerId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    callbackId: z.string().min(1),
    channelId: z.string().min(1).optional(),
    kind: z.literal("shortcut"),
    messageText: z.string().optional(),
    messageTs: z.string().min(1).optional(),
    triggerId: z.string().min(1).optional(),
    type: z.enum(["shortcut", "message_action"]).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    channelId: z.string().min(1),
    eventId: z.string().min(1).optional(),
    kind: z.literal("stop"),
    streamingMessageTs: z.array(z.string()).optional(),
    threadTs: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
  }),
  z.object({
    ...DeliverBaseFields,
    event: z.intersection(RecordSchema, z.object({ type: z.string().min(1) })),
    eventId: z.string().min(1).optional(),
    kind: z.literal("event"),
  }),
]);

export type ParsedControlDeliver =
  | ({ readonly forward?: boolean; readonly kind: "message" } & SlackMessageRequestOptions)
  | ({ readonly forward?: boolean; readonly kind: "action" } & SlackActionRequestOptions)
  | ({
      readonly forward?: boolean;
      readonly kind: "view_submission";
    } & SlackViewSubmissionRequestOptions)
  | ({ readonly forward?: boolean; readonly kind: "view_closed" } & SlackViewClosedRequestOptions)
  | ({
      readonly forward?: boolean;
      readonly kind: "slash_command";
    } & SlackSlashCommandRequestOptions)
  | ({ readonly forward?: boolean; readonly kind: "shortcut" } & SlackShortcutRequestOptions)
  | ({ readonly forward?: boolean; readonly kind: "stop" } & SlackStopRequestOptions)
  | ({ readonly forward?: boolean; readonly kind: "event" } & SlackCustomEventRequestOptions);

export function parseControlDeliver(
  raw: unknown,
):
  | { readonly ok: true; readonly value: ParsedControlDeliver }
  | { readonly ok: false; readonly error: string } {
  const parsed = ControlDeliverSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid_deliver_payload" };
  }
  return { ok: true, value: parsed.data as ParsedControlDeliver };
}

export function parseControlSeed(
  raw: unknown,
):
  | { readonly ok: true; readonly value: SlackSimulatorSeed }
  | { readonly ok: false; readonly error: string } {
  const parsed = ControlSeedSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid_seed" };
  }
  return { ok: true, value: parsed.data as SlackSimulatorSeed };
}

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
  defaultWebhookUrl: string,
): Request {
  const timestamp = String(options.timestampSeconds ?? Math.floor(Date.now() / 1_000));
  const signature = signSlackWebhookBody(signingSecret, timestamp, options.body);
  const headers = new Headers(options.headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", options.contentType ?? "application/json");
  }
  headers.set("x-slack-request-timestamp", timestamp);
  headers.set("x-slack-signature", signature);
  return new Request(options.url ?? defaultWebhookUrl, {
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

function buildEventEnvelope(
  identity: SlackEnvelopeIdentity,
  event: Record<string, unknown>,
  eventTime: number,
  eventId?: string,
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
    event,
    event_id: eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`,
    event_time: eventTime,
    team_id: identity.teamId,
    type: "event_callback",
  };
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
    readonly actionToken?: string;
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
  const channelType = slackEventChannelType(input.channelKind);

  if (input.editedTs !== undefined) {
    return buildEventEnvelope(
      identity,
      {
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
      input.eventTime,
      input.eventId,
    );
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
  if (!input.mention) event.channel_type = channelType;
  if (input.actionToken !== undefined) event.action_token = input.actionToken;
  if (input.botId !== undefined) event.bot_id = input.botId;
  if (input.subtype !== undefined) event.subtype = input.subtype;
  if (input.blocks !== undefined) event.blocks = input.blocks;
  if (input.attachments !== undefined) event.attachments = input.attachments;
  if (input.threadTs !== undefined && input.threadTs !== input.ts) {
    event.thread_ts = input.threadTs;
  }
  if (input.files !== undefined && input.files.length > 0) {
    event.files = input.files;
    if (input.subtype === undefined && !input.mention) {
      event.subtype = "file_share";
    }
  }

  return buildEventEnvelope(identity, event, input.eventTime, input.eventId);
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
  if (options.threadTs !== undefined) event.thread_ts = options.threadTs;
  if (options.streamingMessageTs !== undefined) {
    event.streaming_message_ts = [...options.streamingMessageTs];
  }
  return buildEventEnvelope(identity, event, eventTime, options.eventId);
}

export function buildCustomEventEnvelope(
  identity: SlackEnvelopeIdentity,
  options: SlackCustomEventRequestOptions,
  eventTime: number,
): Record<string, unknown> {
  return buildEventEnvelope(identity, options.event, eventTime, options.eventId);
}

export function decodeFileBytes(input: SlackSimulatedFileInput): Uint8Array {
  if (input.bytesBase64 !== undefined) {
    const cleaned = input.bytesBase64.replace(/\s+/gu, "");
    if (cleaned.length % 4 !== 0 || !BASE64_PATTERN.test(cleaned)) {
      throw new TypeError(`Invalid base64 payload for file ${input.name}.`);
    }
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  if (input.bytes instanceof Uint8Array) return new Uint8Array(input.bytes);
  if (typeof input.bytes === "string") return new Uint8Array(Buffer.from(input.bytes, "utf8"));
  throw new TypeError(`File ${input.name} must provide bytes or bytesBase64.`);
}
