import type {
  SlackAppMentionPayload,
  SlackDirectMessagePayload,
  SlackFile,
} from "#compiled/@chat-adapter/slack/webhook.js";
import { asNonEmptyString, asNumber, asString } from "#public/channels/shared/json.js";
import { resolveSlackInboundMrkdwn } from "#public/channels/slack/inbound-content.js";
import { slackMrkdwnToGfm } from "#public/channels/slack/mrkdwn.js";
import { isObject } from "#shared/guards.js";

/**
 * Author metadata for an inbound Slack message. Channel-owned shape;
 * does not depend on the chat SDK's `Author` interface.
 */
export interface SlackAuthor {
  readonly userId: string;
  readonly userName: string | undefined;
  /** Slack real name; set by `messageContext.users`. */
  readonly fullName: string | undefined;
  /** Slack display name; set by `messageContext.users`. */
  readonly displayName?: string;
  /** Slack email; set by `messageContext.users` with `email: true`. */
  readonly email?: string;
  readonly isBot: boolean;
  readonly isMe: boolean;
}

/**
 * Inbound Slack file attachment. The channel reads only `type`, `url`,
 * `name`, `mimeType`, and `size`. The full Slack file object stays
 * available on {@link SlackMessage.raw}.
 */
export interface SlackAttachment {
  readonly id: string;
  readonly type: "image" | "file" | "video" | "audio";
  readonly url: string | undefined;
  readonly name: string | undefined;
  readonly mimeType: string | undefined;
  readonly size: number | undefined;
}

/**
 * Channel-owned representation of one inbound Slack message.
 *
 * Returned for the triggering Slack event. Replaces the chat SDK
 * `Message` type in the public callback surface (e.g.
 * `onAppMention(ctx, message)`).
 */
export interface SlackMessage {
  /** The message body (mrkdwn). Usually the top-level Slack `text`; when that is empty or a short fallback, derived from Block Kit blocks and legacy attachments on the raw event. */
  readonly text: string;
  /** {@link text} re-rendered as GFM markdown for the agent. */
  readonly markdown: string;
  /** Slack message ts. */
  readonly ts: string;
  /** Thread parent ts (root). Equals {@link ts} for non-thread events. */
  readonly threadTs: string;
  /** Slack channel id. */
  readonly channelId: string;
  /** Slack team id, when the envelope carried one. */
  readonly teamId: string | undefined;
  /** Workspace whose app installation received the message, when Slack reported one. eve pairs it with the author's user id to identify the author. */
  readonly installationTeamId?: string;
  /** Author of the message. May be `undefined` for system events. */
  readonly author: SlackAuthor | undefined;
  /** File / image attachments on the inbound message. */
  readonly attachments: readonly SlackAttachment[];
  /** Slack's `action_token` for this message, when Slack sent one. */
  readonly actionToken?: string;
  /** Raw inbound event payload from Slack. */
  readonly raw: Record<string, unknown>;
}

/** Open-ended Slack Events API payload handed to `slackChannel({ onEvent })`. */
export interface SlackEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

interface SlackEventCallback {
  readonly authorizations?: readonly {
    readonly is_bot?: boolean;
    readonly team_id?: string;
    readonly user_id?: string;
  }[];
  readonly event?: { readonly type?: string } & Record<string, unknown>;
  readonly event_id?: string;
  readonly event_time?: number;
  readonly team_id?: string;
  readonly type: "event_callback";
  readonly [key: string]: unknown;
}

/** Validated Slack Events API callback envelope handed to `onEvent` through {@link SlackInboundEventContext}. */
export interface SlackEventEnvelope extends SlackEventCallback {
  readonly event: SlackEvent;
}

/** A person's edit to one of their Slack messages, handed to `slackChannel({ onMessageEdited })`. */
export interface SlackMessageEdit {
  /** The message as edited: the edited `text`, with the original message's `ts` and thread. */
  readonly message: SlackMessage;
  /** The message's text before the edit (mrkdwn), or `undefined` when Slack didn't include it. */
  readonly previousText: string | undefined;
  /** Slack ts of the edit. */
  readonly editedTs: string;
}

/** Verified inbound identity used to attribute a model-visible Slack message. */
export interface SlackInboundContext {
  readonly botUserId?: string;
  readonly userId: string;
  readonly userName?: string;
  readonly fullName?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly channelId: string;
  readonly isMentioned?: boolean;
  readonly threadTs: string;
  readonly teamId?: string;
}

const POSTED_SUBTYPES = new Set(["bot_message", "file_share", "me_message", "thread_broadcast"]);
const isPostedSubtype = (s: unknown) =>
  s === undefined || s === "" || (typeof s === "string" && POSTED_SUBTYPES.has(s));
const isRemoteFile = (f: Readonly<Record<string, unknown>>) =>
  f.mode === "external" || f.is_external === true;

export function parseSlackEventEnvelope(body: string): SlackEventEnvelope | null {
  const env = JSON.parse(body) as unknown;
  return isObject(env) &&
    env.type === "event_callback" &&
    isObject(env.event) &&
    asNonEmptyString(env.event.type)
    ? (env as SlackEventEnvelope)
    : null;
}

export function slackEventBotUserId(envelope: SlackEventCallback): string | undefined {
  return envelope.authorizations?.find((e) => e.is_bot === true && typeof e.user_id === "string")
    ?.user_id;
}

export function slackEventReceivingBotUserId(envelope: SlackEventCallback): string | undefined {
  const botId = slackEventBotUserId(envelope);
  if (botId !== undefined) return botId;
  const text = asString(envelope.event?.text);
  if (envelope.event?.type !== "app_mention" || text === undefined) return undefined;
  return envelope.authorizations?.find(
    (e) =>
      e.is_bot === undefined && typeof e.user_id === "string" && text.includes(`<@${e.user_id}>`),
  )?.user_id;
}

export function slackEventInstallationTeamId(envelope: SlackEventCallback): string | undefined {
  const auths = envelope.authorizations ?? [];
  return (
    auths.find((e) => e.is_bot === true && typeof e.team_id === "string")?.team_id ??
    auths.find((e) => typeof e.team_id === "string")?.team_id
  );
}

export function parseAppMentionEvent(envelope: SlackEventCallback): SlackMessage | null {
  return envelope.type === "event_callback" && envelope.event?.type === "app_mention"
    ? buildSlackMessage(envelope.event, envelope)
    : null;
}

export function parseMessageEvent(envelope: SlackEventCallback): SlackMessage | null {
  const ev = envelope.event;
  if (envelope.type !== "event_callback" || ev?.type !== "message" || !isPostedSubtype(ev.subtype))
    return null;
  return buildSlackMessage(ev, envelope);
}

export function parseDirectMessageEvent(envelope: SlackEventCallback): SlackMessage | null {
  const ev = envelope.event;
  if (
    envelope.type !== "event_callback" ||
    ev?.type !== "message" ||
    ev.channel_type !== "im" ||
    !isPostedSubtype(ev.subtype) ||
    asNonEmptyString(ev.bot_id)
  ) {
    return null;
  }
  return buildSlackMessage(ev, envelope);
}

export function parseMessageEditEvent(envelope: SlackEventCallback): SlackMessageEdit | null {
  const ev = envelope.event;
  if (
    envelope.type !== "event_callback" ||
    ev?.type !== "message" ||
    ev.subtype !== "message_changed"
  )
    return null;
  const edited = ev.message;
  if (!isObject(edited) || !isObject(edited.edited) || asNonEmptyString(edited.bot_id)) return null;
  const message = buildSlackMessage(
    { ...edited, channel: ev.channel, channel_type: ev.channel_type, type: "message" },
    envelope,
  );
  if (!message?.author) return null;
  const prev = isObject(ev.previous_message) ? ev.previous_message : undefined;
  if (prev) {
    if (isObject(prev.edited) && prev.edited.ts === edited.edited.ts) return null;
    if (prev.text === edited.text) return null;
  }
  return {
    editedTs: asString(edited.edited.ts) ?? asString(ev.ts) ?? message.ts,
    message,
    previousText: prev ? resolveSlackInboundMrkdwn(asString(prev.text) ?? "", prev) : undefined,
  };
}

export function slackMessageFromWebhookPayload(
  payload: SlackAppMentionPayload | SlackDirectMessagePayload,
  installationTeamId?: string,
): SlackMessage | null {
  if (
    payload.kind === "direct_message" &&
    (!isPostedSubtype(payload.subtype) || asNonEmptyString(payload.botId))
  ) {
    return null;
  }
  if (!payload.channelId || !payload.ts) return null;
  const text = resolveSlackInboundMrkdwn(payload.text, payload.raw);
  const files: readonly SlackFile[] = Array.isArray(payload.files) ? payload.files : [];
  return {
    attachments: files
      .filter((f) => !isRemoteFile(f.raw))
      .map(({ id, mimeType, name, size, type, url }) => ({ id, mimeType, name, size, type, url })),
    author: payload.userId
      ? {
          fullName: undefined,
          isBot: Boolean(asNonEmptyString(payload.raw.bot_id)),
          isMe: false,
          userId: payload.userId,
          userName: asString(payload.raw.username),
        }
      : undefined,
    channelId: payload.channelId,
    installationTeamId,
    markdown: slackMrkdwnToGfm(text),
    raw: payload.raw,
    teamId: payload.teamId,
    text,
    threadTs: payload.threadTs,
    ts: payload.ts,
    ...actionTokenOf(payload.raw),
  };
}

export function parseAttachments(
  files: readonly Record<string, unknown>[] | undefined,
): SlackAttachment[] {
  if (!Array.isArray(files)) return [];
  return files
    .filter((f) => !isRemoteFile(f))
    .map((f) => {
      const mimeType = asString(f.mimetype);
      const type = mimeType?.startsWith("image/")
        ? "image"
        : mimeType?.startsWith("video/")
          ? "video"
          : mimeType?.startsWith("audio/")
            ? "audio"
            : "file";
      return {
        id: asString(f.id) ?? "",
        mimeType,
        name: asString(f.name),
        size: asNumber(f.size),
        type,
        url: asString(f.url_private),
      };
    });
}

function buildSlackMessage(
  event: Record<string, unknown>,
  envelope: SlackEventCallback,
): SlackMessage | null {
  const channelId = asNonEmptyString(event.channel);
  const ts = asNonEmptyString(event.ts);
  if (!channelId || !ts) return null;
  const text = resolveSlackInboundMrkdwn(asString(event.text) ?? "", event);
  const userId = asNonEmptyString(event.user);
  return {
    attachments: parseAttachments(
      Array.isArray(event.files) ? (event.files as Record<string, unknown>[]) : undefined,
    ),
    author: userId
      ? {
          fullName: undefined,
          isBot: Boolean(asNonEmptyString(event.bot_id)),
          isMe: false,
          userId,
          userName: asString(event.username),
        }
      : undefined,
    channelId,
    installationTeamId: slackEventInstallationTeamId(envelope),
    markdown: slackMrkdwnToGfm(text),
    raw: event,
    teamId: asString(envelope.team_id),
    text,
    threadTs: asString(event.thread_ts) ?? ts,
    ts,
    ...actionTokenOf(event),
  };
}

function actionTokenOf(raw: Record<string, unknown>): { actionToken?: string } {
  const nested = isObject(raw.assistant_thread) ? raw.assistant_thread.action_token : undefined;
  const token = [raw.action_token, nested].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  return token ? { actionToken: token.trim() } : {};
}
