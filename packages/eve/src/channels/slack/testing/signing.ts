import { createHmac, randomBytes } from "node:crypto";

import type {
  SlackActionRequestOptions,
  SlackJsonObject,
  SlackMessageRequestOptions,
  SlackSignRequestOptions,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
} from "#channels/slack/testing/types.js";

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

export function buildSignedSlackRequest(
  signingSecret: string,
  options: SlackSignRequestOptions,
  nowMs: number,
): Request {
  const timestamp = String(options.timestampSeconds ?? Math.floor(nowMs / 1_000));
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

export function buildMessageEventEnvelope(
  identity: SlackEnvelopeIdentity,
  input: {
    readonly channelId: string;
    readonly channelType: "channel" | "im";
    readonly eventId?: string;
    readonly eventTime: number;
    readonly files?: readonly SlackJsonObject[];
    readonly mention: boolean;
    readonly editedTs?: string;
    readonly previousText?: string;
    readonly text: string;
    readonly threadTs?: string;
    readonly ts: string;
    readonly userId: string;
  },
): SlackJsonObject {
  const eventId = input.eventId ?? `Ev${randomBytes(6).toString("hex").toUpperCase()}`;
  const authorizations = [
    {
      is_bot: true,
      is_enterprise_install: false,
      team_id: identity.teamId,
      user_id: identity.botUserId,
    },
  ];

  if (input.editedTs !== undefined) {
    return {
      api_app_id: identity.appId,
      authorizations,
      event: {
        channel: input.channelId,
        channel_type: input.channelType,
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

  const event: SlackJsonObject = {
    channel: input.channelId,
    channel_type: input.channelType,
    event_ts: input.ts,
    team: identity.teamId,
    text: input.text,
    ts: input.ts,
    type: input.mention ? "app_mention" : "message",
    user: input.userId,
  };
  if (input.threadTs !== undefined && input.threadTs !== input.ts) {
    event.thread_ts = input.threadTs;
  }
  if (input.files !== undefined && input.files.length > 0) {
    event.files = input.files;
    if (input.channelType === "im") {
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
  const payload = {
    actions: [options.action.payload],
    api_app_id: identity.appId,
    channel: { id: options.action.channelId },
    message: {
      blocks: options.action.messageBlocks,
      ...(options.action.threadTs !== undefined && { thread_ts: options.action.threadTs }),
      ts: options.action.messageTs,
    },
    response_url: responseUrl,
    team: { id: identity.teamId },
    trigger_id: options.triggerId ?? `trig_${randomBytes(6).toString("hex")}`,
    type: "block_actions",
    user: { id: user.id, name: user.name, team_id: identity.teamId, username: user.name },
  };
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

export function buildStopEventEnvelope(
  identity: SlackEnvelopeIdentity,
  options: SlackStopRequestOptions,
  ts: string,
  eventTime: number,
  userId: string,
): SlackJsonObject {
  const event: SlackJsonObject = {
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

export type ResolvedSlackMessageOptions = SlackMessageRequestOptions;
