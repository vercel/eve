import { createHash, createPublicKey, verify } from "node:crypto";

import type { FetchFileResult } from "#channel/adapter.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { findPendingAuthorization } from "#channel/pending-authorization.js";
import type { Session } from "#channel/session.js";
import type { SignIn } from "#channel/sign-in.js";
import type { SessionAuthContext } from "#channel/types.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { readLimitedBytes } from "#internal/attachments/limited-read.js";
import { createLogger } from "#internal/logging.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import { splitMessageText } from "#public/channels/shared/chunking.js";
import { parseJsonBody } from "#public/channels/shared/http.js";
import {
  asArray,
  asNonEmptyString,
  asNumber,
  asRecord,
  asString,
} from "#public/channels/shared/json.js";
import { buildContextBlock } from "#public/channels/shared/platform.js";
import { resolveSecret, verifyWebhookRequest } from "#public/channels/shared/verify.js";
import { chunk, truncate } from "#public/channels/text.js";
import { DEFAULT_UPLOAD_POLICY } from "#public/channels/upload-policy.js";
import { parseAnswer, type ValidatedAnswer } from "#shared/input.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";

const log = createLogger("discord.protocol");

/** Discord application id or async secret provider. */
export type DiscordApplicationId = string | (() => string | Promise<string>);
/** Discord bot token or async secret provider. */
export type DiscordBotToken = string | (() => string | Promise<string>);
/** Discord application public key or async secret provider. */
export type DiscordPublicKey = string | (() => string | Promise<string>);
/** Fetch implementation override. */
export type DiscordFetch = typeof fetch;
/** Caller-supplied inbound webhook verifier replacing Ed25519 verification. */
export type DiscordWebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

/** Credentials for the Discord channel and its API. */
export interface DiscordChannelCredentials {
  readonly applicationId?: DiscordApplicationId;
  readonly botToken?: DiscordBotToken;
  readonly publicKey?: DiscordPublicKey;
  readonly webhookVerifier?: DiscordWebhookVerifier;
}

/** Shared Discord API options. */
export interface DiscordApiOptions {
  readonly apiBaseUrl?: string;
  readonly credentials?: DiscordChannelCredentials;
  readonly fetch?: DiscordFetch;
}

/** Raw Discord API call result. */
export interface DiscordApiResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}

/** Minimal Discord message object returned by channel write operations. */
export interface DiscordPostedMessage {
  readonly id: string;
  readonly channelId?: string;
  readonly raw: unknown;
}

/** JSON body for Discord message endpoints. */
export interface DiscordMessageBody {
  readonly allowed_mentions?: Readonly<Record<string, unknown>>;
  readonly components?: readonly Readonly<Record<string, unknown>>[];
  readonly content?: string;
  readonly flags?: number;
  readonly tts?: boolean;
}

/** Wire `type` integers for handled Discord interactions. */
export const DISCORD_INTERACTION_TYPE = {
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  MODAL_SUBMIT: 5,
  PING: 1,
} as const;
export const DISCORD_INTERACTION_RESPONSE_TYPE = {
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  MODAL: 9,
  PONG: 1,
} as const;
export const DISCORD_COMPONENT_TYPE = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_INPUT: 4,
} as const;
export const DISCORD_EPHEMERAL_MESSAGE_FLAG = 1 << 6;
export const DISCORD_NO_MENTIONS: JsonObject = { parse: [] };
export const DISCORD_MESSAGE_CONTENT_MAX_LENGTH = 2000;
export const DISCORD_HITL_CUSTOM_ID_PREFIX = "eve_input:";
export const DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX = "eve_input_freeform:";
export const DISCORD_HITL_FREEFORM_TEXT_INPUT_ID = "eve_freeform_text";
export const DISCORD_AUTHORIZATION_CUSTOM_ID_PREFIX = "eve_auth:";

/** Discord user metadata surfaced by inbound interactions. */
export interface DiscordUser {
  readonly avatar?: string;
  readonly discriminator?: string;
  readonly globalName?: string;
  readonly id: string;
  readonly isBot: boolean;
  readonly username: string;
}

/** Discord guild member metadata. */
export interface DiscordMember {
  readonly nick?: string;
  readonly roles: readonly string[];
  readonly user: DiscordUser;
}

/** Common fields shared by parsed Discord interactions. */
export interface DiscordInteractionBase {
  readonly applicationId: string;
  readonly channelId: string;
  readonly channelType?: number;
  readonly guildId?: string;
  readonly id: string;
  readonly member?: DiscordMember;
  readonly token: string;
  readonly user: DiscordUser;
  readonly raw: Record<string, unknown>;
}

/** Slash-command option from Discord's interaction payload. */
export interface DiscordCommandOption {
  readonly name: string;
  readonly type?: number;
  readonly value?: string | number | boolean;
  readonly options: readonly DiscordCommandOption[];
}

/** A file attached to a slash command or message. */
export interface DiscordAttachment {
  readonly id: string;
  readonly url: string;
  readonly filename: string;
  readonly contentType?: string;
  readonly size?: number;
}

/** Parsed Discord slash/application command interaction. */
export interface DiscordCommandInteraction extends DiscordInteractionBase {
  readonly attachments: readonly DiscordAttachment[];
  readonly commandId?: string;
  readonly commandName: string;
  readonly options: readonly DiscordCommandOption[];
  readonly type: typeof DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND;
}

/** Parsed Discord message-component interaction. */
export interface DiscordComponentInteraction extends DiscordInteractionBase {
  readonly componentType: number;
  readonly customId: string;
  readonly messageId: string;
  readonly type: typeof DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT;
  readonly values: readonly string[];
}

/** Parsed Discord modal-submit interaction. */
export interface DiscordModalSubmitInteraction extends DiscordInteractionBase {
  readonly customId: string;
  readonly messageId?: string;
  readonly textInputs: Readonly<Record<string, string>>;
  readonly type: typeof DISCORD_INTERACTION_TYPE.MODAL_SUBMIT;
}

/** Parsed Discord interaction variants handled by the native channel. */
export type DiscordInteraction =
  | DiscordCommandInteraction
  | DiscordComponentInteraction
  | DiscordModalSubmitInteraction;

/** Fields rendered into the `<discord_context>` block. */
export interface DiscordInboundContext {
  readonly applicationId?: string;
  readonly channelId: string;
  readonly commandName?: string;
  readonly guildId?: string;
  readonly interactionId?: string;
  readonly messageId?: string;
  readonly userId: string;
  readonly username?: string;
}

export interface DiscordVerifyOptions {
  readonly publicKey: DiscordPublicKey | undefined;
  readonly webhookVerifier?: DiscordWebhookVerifier;
  readonly maxSkewSeconds?: number;
}

export interface DiscordAuthorizationReveal {
  readonly attempt: string;
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const ATTACHMENT_OPTION_TYPE = 11;
const DISCORD_RESPONSE_INSTRUCTIONS =
  "Reply for Discord in concise Markdown. Avoid mass mentions, long tables, " +
  "and messages that need more than a few short posts.";
const NOT_YOURS = "Only the person who needs to sign in can open this sign-in.";

/** Builds the channel-local continuation token (`<channelId>:<conversationId>`). */
export const discordContinuationToken = ({
  channelId,
  conversationId,
}: {
  readonly channelId: string;
  readonly conversationId?: string | undefined;
}): string => `${channelId}:${conversationId ?? ""}`;

export const resolveDiscordApplicationId = (id?: DiscordApplicationId) =>
  resolveSecret(id, "DISCORD_APPLICATION_ID");
export const resolveDiscordBotToken = (token?: DiscordBotToken) =>
  resolveSecret(token, "DISCORD_BOT_TOKEN");
export const resolveDiscordPublicKey = (key?: DiscordPublicKey) =>
  resolveSecret(key, "DISCORD_PUBLIC_KEY");

export async function callDiscordApi(input: {
  readonly apiBaseUrl?: string;
  readonly body?: JsonObject;
  readonly botToken?: DiscordBotToken;
  readonly fetch?: DiscordFetch;
  readonly method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  readonly path: string;
}): Promise<DiscordApiResponse> {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (input.botToken !== undefined)
    headers.set("authorization", `Bot ${await resolveDiscordBotToken(input.botToken)}`);
  const response = await (input.fetch ?? fetch)(
    `${input.apiBaseUrl ?? "https://discord.com/api/v10"}${input.path}`,
    {
      ...(input.body !== undefined && { body: JSON.stringify(parseJsonObject(input.body)) }),
      headers,
      method: input.method ?? "POST",
    },
  );
  return {
    body: (await parseJsonBody(response)) ?? null,
    ok: response.ok,
    status: response.status,
  };
}

async function discordWrite(
  input: DiscordApiOptions,
  path: string,
  label: string,
  opts: {
    readonly body?: DiscordMessageBody;
    readonly botAuth?: boolean;
    readonly method?: "PATCH" | "POST";
  } = {},
): Promise<DiscordPostedMessage> {
  const res = await callDiscordApi({
    apiBaseUrl: input.apiBaseUrl,
    ...(opts.body !== undefined && {
      body: parseJsonObject({
        ...opts.body,
        allowed_mentions: opts.body.allowed_mentions ?? DISCORD_NO_MENTIONS,
      }),
    }),
    ...(opts.botAuth && { botToken: input.credentials?.botToken }),
    fetch: input.fetch,
    method: opts.method,
    path,
  });
  if (!res.ok) throw new Error(`Discord ${label} failed with HTTP ${res.status}.`);
  const raw = asRecord(res.body);
  return { channelId: asString(raw?.channel_id), id: asString(raw?.id) ?? "", raw: res.body };
}

export const sendDiscordChannelMessage = (
  i: DiscordApiOptions & { readonly body: DiscordMessageBody; readonly channelId: string },
) =>
  discordWrite(i, `/channels/${encodeURIComponent(i.channelId)}/messages`, "create message", {
    body: i.body,
    botAuth: true,
  });

export async function triggerDiscordTypingIndicator(
  i: DiscordApiOptions & { readonly channelId: string },
): Promise<void> {
  await discordWrite(i, `/channels/${encodeURIComponent(i.channelId)}/typing`, "typing indicator", {
    botAuth: true,
  });
}

export async function editDiscordOriginalResponse(
  i: DiscordApiOptions & { readonly body: DiscordMessageBody; readonly interactionToken: string },
): Promise<DiscordPostedMessage> {
  const appId = await resolveDiscordApplicationId(i.credentials?.applicationId);
  return discordWrite(
    i,
    `/webhooks/${encodeURIComponent(appId)}/${encodeURIComponent(i.interactionToken)}/messages/@original`,
    "edit original response",
    { body: i.body, method: "PATCH" },
  );
}

export async function createDiscordFollowupMessage(
  i: DiscordApiOptions & { readonly body: DiscordMessageBody; readonly interactionToken: string },
): Promise<DiscordPostedMessage> {
  const appId = await resolveDiscordApplicationId(i.credentials?.applicationId);
  return discordWrite(
    i,
    `/webhooks/${encodeURIComponent(appId)}/${encodeURIComponent(i.interactionToken)}`,
    "followup message",
    { body: i.body },
  );
}

export const splitDiscordMessageContent = (content: string): readonly string[] =>
  splitMessageText(content, DISCORD_MESSAGE_CONTENT_MAX_LENGTH);

export function verifyDiscordRequest(
  request: Request,
  options: DiscordVerifyOptions,
): Promise<string> {
  return verifyWebhookRequest(request, {
    channelName: "discordChannel",
    webhookVerifier: options.webhookVerifier,
    async verifyNative(req, body) {
      const publicKey = await resolveDiscordPublicKey(options.publicKey);
      const signature = req.headers.get("x-signature-ed25519") ?? "";
      const timestamp = req.headers.get("x-signature-timestamp") ?? "";
      if (!signature || !timestamp)
        throw new Error("discordChannel: inbound request missing Discord signature headers.");
      const ts = Number(timestamp);
      if (!Number.isFinite(ts))
        throw new Error("discordChannel: inbound request has malformed timestamp.");
      if (Math.abs(Math.floor(Date.now() / 1000) - ts) > (options.maxSkewSeconds ?? 300)) {
        throw new Error("discordChannel: inbound request timestamp outside allowed skew.");
      }
      if (!verifyDiscordSignature({ body, publicKey, signature, timestamp })) {
        throw new Error("discordChannel: inbound request signature mismatch.");
      }
    },
  });
}

export function verifyDiscordSignature(input: {
  readonly body: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly timestamp: string;
}): boolean {
  try {
    const pub = Buffer.from(input.publicKey, "hex");
    const sig = Buffer.from(input.signature, "hex");
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = createPublicKey({
      format: "der",
      key: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
      type: "spki",
    });
    return verify(null, Buffer.from(`${input.timestamp}${input.body}`), key, sig);
  } catch (error) {
    log.debug("Discord signature verification threw", { error });
    return false;
  }
}

export function discordCommandContent(
  text: string,
  attachments: readonly DiscordAttachment[],
): MessageContent {
  if (attachments.length === 0) return text;
  const parts: MessagePart[] = text.trim() ? [{ text, type: "text" }] : [];
  for (const a of attachments) {
    parts.push(
      a.size !== undefined && a.size > DEFAULT_UPLOAD_POLICY.maxBytes
        ? {
            text: `Attachment ${a.filename} was not retrieved: it is over the upload limit.`,
            type: "text",
          }
        : {
            data: new URL(a.url),
            filename: a.filename,
            mediaType: a.contentType ?? "application/octet-stream",
            type: "file",
          },
    );
  }
  return parts;
}

export function createDiscordFetchFile(
  fetchImpl: DiscordFetch = fetch,
): (url: string) => Promise<FetchFileResult | null> {
  return async (url) => {
    const p = URL.parse(url);
    if (p?.protocol !== "https:" || !DISCORD_CDN_HOSTS.has(p.hostname)) return null;
    const res = await fetchImpl(url, { redirect: "error" });
    if (!res.ok)
      throw new EveAttachmentError({
        adapterKind: "discord",
        kind: "resolver-threw",
        message: `Discord file fetch returned HTTP ${res.status}.`,
      });
    return {
      bytes: await readLimitedBytes(res, DEFAULT_UPLOAD_POLICY.maxBytes, "discord"),
      mediaType: res.headers.get("content-type") ?? undefined,
    };
  };
}

export function parseDiscordUser(value: unknown): DiscordUser | null {
  const r = asRecord(value);
  const id = asNonEmptyString(r?.id);
  const username = asNonEmptyString(r?.username);
  return r && id && username
    ? {
        avatar: asNonEmptyString(r.avatar),
        discriminator: asNonEmptyString(r.discriminator),
        globalName: asNonEmptyString(r.global_name),
        id,
        isBot: r.bot === true,
        username,
      }
    : null;
}

export function parseDiscordAttachment(raw: unknown): DiscordAttachment | null {
  const r = asRecord(raw);
  const id = asNonEmptyString(r?.id);
  const url = asNonEmptyString(r?.url);
  const filename = asNonEmptyString(r?.filename);
  return r && id && url && filename
    ? { contentType: asNonEmptyString(r.content_type), filename, id, size: asNumber(r.size), url }
    : null;
}

export function parseDiscordInteraction(value: unknown): DiscordInteraction | null {
  const raw = asRecord(value);
  const type = raw?.type;
  if (!raw || (type !== 2 && type !== 3 && type !== 5)) return null;
  const id = asNonEmptyString(raw.id);
  const applicationId = asNonEmptyString(raw.application_id);
  const channelId = asNonEmptyString(raw.channel_id);
  const token = asNonEmptyString(raw.token);
  const memberRec = asRecord(raw.member);
  const memberUser = memberRec ? parseDiscordUser(memberRec.user) : null;
  const member: DiscordMember | undefined =
    memberRec && memberUser
      ? {
          nick: asNonEmptyString(memberRec.nick),
          roles: (asArray(memberRec.roles) ?? []).filter((x): x is string => typeof x === "string"),
          user: memberUser,
        }
      : undefined;
  const user = parseDiscordUser(raw.user) ?? member?.user ?? null;
  const data = asRecord(raw.data);
  if (!id || !applicationId || !channelId || !token || !user || !data) return null;

  const base: DiscordInteractionBase = {
    applicationId,
    channelId,
    channelType: asNumber(asRecord(raw.channel)?.type),
    guildId: asNonEmptyString(raw.guild_id),
    id,
    member,
    raw,
    token,
    user,
  };
  if (type === 2) {
    const commandName = asNonEmptyString(data.name);
    if (!commandName) return null;
    const options = parseOptions(data.options);
    const byId = asRecord(asRecord(data.resolved)?.attachments);
    const attachments = byId
      ? attachmentOptionIds(options).flatMap(
          (aid) => parseDiscordAttachment({ ...asRecord(byId[aid]), id: aid }) ?? [],
        )
      : [];
    return {
      ...base,
      attachments,
      commandId: asNonEmptyString(data.id),
      commandName,
      options,
      type,
    };
  }
  const customId = asNonEmptyString(data.custom_id);
  if (!customId) return null;
  const messageId = asNonEmptyString(asRecord(raw.message)?.id);
  if (type === 3) {
    return messageId
      ? {
          ...base,
          componentType: asNumber(data.component_type) ?? 0,
          customId,
          messageId,
          type,
          values: (asArray(data.values) ?? []).filter((x): x is string => typeof x === "string"),
        }
      : null;
  }
  const textInputs: Record<string, string> = {};
  for (const row of asArray(data.components) ?? []) {
    for (const c of asArray(asRecord(row)?.components) ?? []) {
      const rec = asRecord(c);
      const cid = asNonEmptyString(rec?.custom_id);
      if (cid && typeof rec?.value === "string") textInputs[cid] = rec.value;
    }
  }
  return { ...base, customId, messageId, textInputs, type };
}

function parseOptions(value: unknown): DiscordCommandOption[] {
  return (asArray(value) ?? []).flatMap((item) => {
    const r = asRecord(item);
    const name = asNonEmptyString(r?.name);
    if (!r || !name) return [];
    const v = r.value;
    return [
      {
        name,
        options: parseOptions(r.options),
        type: asNumber(r.type),
        value:
          typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined,
      },
    ];
  });
}

function attachmentOptionIds(options: readonly DiscordCommandOption[]): string[] {
  return options.flatMap((o) => [
    ...(o.type === ATTACHMENT_OPTION_TYPE && typeof o.value === "string" ? [o.value] : []),
    ...attachmentOptionIds(o.options),
  ]);
}

export function commandInteractionMessage(interaction: DiscordCommandInteraction): string {
  const find = (opts: readonly DiscordCommandOption[]): string | number | boolean | undefined => {
    for (const o of opts) {
      if (o.name === "message" && o.value !== undefined) return o.value;
      const nested = find(o.options);
      if (nested !== undefined) return nested;
    }
    return undefined;
  };
  const msg = find(interaction.options);
  if (typeof msg === "string" && msg.trim()) return msg;
  const fmt = (opts: readonly DiscordCommandOption[]): string =>
    opts
      .map((o) =>
        o.type === ATTACHMENT_OPTION_TYPE
          ? ""
          : o.value !== undefined
            ? `${o.name}:${String(o.value)}`
            : fmt(o.options)
              ? `${o.name} ${fmt(o.options)}`
              : o.name,
      )
      .filter(Boolean)
      .join(" ");
  const text = fmt(interaction.options);
  return text ? `/${interaction.commandName} ${text}` : `/${interaction.commandName}`;
}

export const formatDiscordContextBlock = (c: DiscordInboundContext): string =>
  buildContextBlock("discord_context", [
    ["response_medium", "discord"],
    ["response_instructions", DISCORD_RESPONSE_INSTRUCTIONS],
    ["application_id", c.applicationId],
    ["user_id", c.userId],
    ["username", c.username],
    ["channel_id", c.channelId],
    ["guild_id", c.guildId],
    ["interaction_id", c.interactionId],
    ["message_id", c.messageId],
    ["command_name", c.commandName],
  ]);

const actionRow = (components: readonly Record<string, unknown>[]) => ({ components, type: 1 });
const hitlId = (prefix: string, requestId: string, optionId?: string) =>
  `${prefix}${JSON.stringify(optionId === undefined ? [requestId] : [requestId, optionId])}`;
const encodeHitlId = (prefix: string, requestId: string, optionId?: string) => {
  const id = hitlId(prefix, requestId, optionId);
  if (id.length > 100)
    throw new Error("discordChannel: HITL custom_id exceeded Discord's 100-character limit.");
  return id;
};

function decodeHitlId(
  customId: string,
  prefix: string,
): { readonly requestId: string; readonly optionId?: string } | null {
  if (!customId.startsWith(prefix)) return null;
  let fields: unknown;
  try {
    fields = JSON.parse(customId.slice(prefix.length));
  } catch {
    return null;
  }
  if (!Array.isArray(fields) || fields.length < 1 || fields.length > 2) return null;
  const [requestId, optionId] = fields as unknown[];
  if (typeof requestId !== "string" || !requestId) return null;
  return optionId === undefined
    ? { requestId }
    : typeof optionId === "string"
      ? { optionId, requestId }
      : null;
}

const buttonStyle = (s: InteractionOption["style"]) =>
  s === "primary" ? 1 : s === "danger" ? 4 : 2;

export function renderInteractionComponents(
  request: Interaction,
): readonly Readonly<Record<string, unknown>>[] {
  const { allowFreeform, display, initialOptionId, options } = request.request;
  if (options?.length && display === "select") {
    const shown = options.slice(0, 25);
    const initial = shown.find((o) => o.id === initialOptionId);
    const rows: Record<string, unknown>[] = [
      actionRow([
        {
          custom_id: encodeHitlId(DISCORD_HITL_CUSTOM_ID_PREFIX, request.interactionId),
          options: shown.map((o) => {
            if (o.id.length > 100)
              throw new Error(
                "discordChannel: select option ids must be at most 100 characters, Discord's option value limit.",
              );
            return {
              label: truncate(o.label, 100),
              value: o.id,
              ...(o.description !== undefined && { description: truncate(o.description, 100) }),
              ...(o === initial && { default: true }),
            };
          }),
          placeholder: "Choose an option",
          type: 3,
        },
      ]),
    ];
    const useId = initial
      ? hitlId(DISCORD_HITL_CUSTOM_ID_PREFIX, request.interactionId, initial.id)
      : undefined;
    if (initial && useId && useId.length <= 100) {
      rows.push(
        actionRow([
          { custom_id: useId, label: truncate(`Use ${initial.label}`, 80), style: 1, type: 2 },
        ]),
      );
    }
    return rows;
  }
  if (options?.length) {
    return chunk(options.slice(0, 25), 5).map((row) =>
      actionRow(
        row.map((o) => ({
          custom_id: encodeHitlId(DISCORD_HITL_CUSTOM_ID_PREFIX, request.interactionId, o.id),
          label: truncate(o.label, 80),
          style: buttonStyle(o.style),
          type: 2,
        })),
      ),
    );
  }
  return allowFreeform === true || !options?.length
    ? [
        actionRow([
          {
            custom_id: encodeHitlId(DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX, request.interactionId),
            label: "Type your answer",
            style: 1,
            type: 2,
          },
        ]),
      ]
    : [];
}

export function buildFreeformModalResponse(input: {
  readonly customId: string;
  readonly prompt: string | undefined;
}): Record<string, unknown> {
  const payload = decodeHitlId(input.customId, DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX);
  if (!payload) throw new Error("discordChannel: freeform custom_id is malformed.");
  return {
    data: {
      components: [
        actionRow([
          {
            custom_id: DISCORD_HITL_FREEFORM_TEXT_INPUT_ID,
            label: "Answer",
            max_length: 4000,
            min_length: 1,
            placeholder: "Type your answer here...",
            required: true,
            style: 2,
            type: 4,
          },
        ]),
      ],
      custom_id: encodeHitlId(DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX, payload.requestId),
      title: truncate(input.prompt ?? "Your answer", 45),
    },
    type: DISCORD_INTERACTION_RESPONSE_TYPE.MODAL,
  };
}

export const isDiscordFreeformComponent = (customId: string): boolean =>
  decodeHitlId(customId, DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX) !== null;

export function deriveComponentAnswers(i: DiscordComponentInteraction): readonly ValidatedAnswer[] {
  const p = decodeHitlId(i.customId, DISCORD_HITL_CUSTOM_ID_PREFIX);
  const optionId = p?.optionId ?? i.values[0];
  return p && optionId !== undefined ? [parseAnswer({ interactionId: p.requestId, optionId })] : [];
}

export function deriveModalAnswers(i: DiscordModalSubmitInteraction): readonly ValidatedAnswer[] {
  const p = decodeHitlId(i.customId, DISCORD_HITL_FREEFORM_CUSTOM_ID_PREFIX);
  const text = i.textInputs[DISCORD_HITL_FREEFORM_TEXT_INPUT_ID];
  return p && text !== undefined ? [parseAnswer({ interactionId: p.requestId, text })] : [];
}

const attemptDigest = (e: Pick<SignIn, "interactionId" | "name">) =>
  createHash("sha256")
    .update(JSON.stringify([e.name, e.interactionId]))
    .digest("base64url")
    .slice(0, 32);

export function renderDiscordAuthorizationPrompt(e: SignIn): DiscordMessageBody {
  const content = [
    `Sign in to ${e.displayName} to continue.`,
    e.instructions,
    e.userCode
      ? `If ${e.displayName} asks for a confirmation code, enter ${e.userCode}.`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
  return e.url
    ? {
        components: [
          actionRow([{ label: `Sign in to ${e.displayName}`, style: 5, type: 2, url: e.url }]),
        ],
        content,
      }
    : { content };
}

export function renderDiscordAuthorizationStatus(e: SignIn): DiscordMessageBody {
  const userId = /^discord:(\d+)$/u.exec(e.principalId ?? "")?.[1];
  return {
    components: [
      actionRow([
        {
          custom_id: `${DISCORD_AUTHORIZATION_CUSTOM_ID_PREFIX}${attemptDigest(e)}`,
          label: "Sign in",
          style: 1,
          type: 2,
        },
      ]),
    ],
    content: `${userId ? `<@${userId}> needs` : "Someone needs"} to sign in to ${e.displayName} to continue. Only they can open the sign-in.`,
  };
}

export function readDiscordAuthorizationReveal(
  customId: string,
): DiscordAuthorizationReveal | null {
  if (!customId.startsWith(DISCORD_AUTHORIZATION_CUSTOM_ID_PREFIX)) return null;
  const attempt = customId.slice(DISCORD_AUTHORIZATION_CUSTOM_ID_PREFIX.length);
  return attempt ? { attempt } : null;
}

export async function answerDiscordAuthorizationReveal(input: {
  readonly auth: SessionAuthContext | null;
  readonly resolveSession: () => Promise<Session | undefined>;
  readonly reveal: DiscordAuthorizationReveal;
}): Promise<DiscordMessageBody> {
  if (input.auth === null) return { content: NOT_YOURS };
  let event: SignIn | undefined;
  try {
    const session = await input.resolveSession();
    event =
      session &&
      (await findPendingAuthorization(session, (c) => attemptDigest(c) === input.reveal.attempt));
  } catch (error) {
    log.error("Discord sign-in lookup failed", { error });
  }
  if (event === undefined) return { content: "This sign-in is no longer active." };
  return input.auth.principalId !== event.principalId
    ? { content: NOT_YOURS }
    : renderDiscordAuthorizationPrompt(event);
}

export const discordJsonBody = (body: Record<string, unknown>): Response =>
  Response.json(parseJsonObject(body), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export const discordJson = (
  input: { readonly content: string; readonly ephemeral?: boolean } | Record<string, unknown>,
): Response =>
  "content" in input && typeof input.content === "string"
    ? discordJsonBody({
        data: {
          allowed_mentions: { parse: [] },
          content: input.content,
          ...(input.ephemeral === true && { flags: DISCORD_EPHEMERAL_MESSAGE_FLAG }),
        },
        type: 4,
      })
    : discordJsonBody(input);

export const discordDeferredJson = (ephemeral: boolean): Response =>
  discordJsonBody({
    type: 5,
    ...(ephemeral && { data: { flags: DISCORD_EPHEMERAL_MESSAGE_FLAG } }),
  });
