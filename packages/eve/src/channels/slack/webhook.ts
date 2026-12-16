import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import { parseSlackWebhookBody } from "#compiled/@chat-adapter/slack/webhook.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import {
  buildSlackWorkspaceHandle,
  slackCodeChannelContinuationToken,
} from "#channels/slack/api.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import {
  isSlackCodeChannel,
  isSlackCodeChannelOriginContext,
  setSlackCodeChannelStatus,
} from "#channels/slack/code-channel.js";
import { defaultOnMessage, defaultOnMessageEdited } from "#channels/slack/defaults.js";
import {
  parseMessageEditEvent,
  parseMessageEvent,
  parseSlackEventEnvelope,
  slackEventBotUserId,
  slackEventInstallationTeamId,
  slackEventReceivingBotUserId,
  slackMessageFromWebhookPayload,
  type SlackEventEnvelope,
  type SlackMessage,
  type SlackMessageEdit,
} from "#channels/slack/inbound.js";
import type { SlackConversationKindReader } from "#channels/slack/privacy.js";
import {
  dispatchSlackEvent,
  dispatchSlackMessage,
  mentionsBot,
  messageMentionsBot,
  slackMentionKey,
  type SlackCodeChannelOnly,
  type SlackMessageKind,
} from "#channels/slack/dispatch.js";
import type {
  SlackChannelConfig,
  SlackChannelCredentials,
  SlackChannelState,
} from "#channels/slack/types.js";
import type { SlackRenderChain } from "#channels/slack/renderers.js";
import type { SlackUserResolver } from "#channels/slack/user-info.js";
import type { UploadPolicy } from "#channel/upload-policy.js";
import { verifySlackRequest } from "#channels/slack/verify.js";
import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("slack.webhook");

const MAX_HANDLED_EVENTS = 10_000;

function markEventHandled(eventId: string, handledEvents: Set<string>): void {
  handledEvents.add(eventId);
  if (handledEvents.size > MAX_HANDLED_EVENTS) {
    while (handledEvents.size > MAX_HANDLED_EVENTS / 2) {
      handledEvents.delete(handledEvents.values().next().value!);
    }
  }
}

export async function handleEventPost(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly body: string;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly headers: Headers;
  readonly waitUntil: (task: Promise<unknown>) => void;
  readonly config: SlackChannelConfig;
  readonly received: SlackRenderChain["received"];
  readonly userResolver: SlackUserResolver | undefined;
  readonly conversationKindReader: SlackConversationKindReader;
  readonly uploadPolicy: UploadPolicy;
  readonly handledEvents: Set<string>;
}): Promise<Response> {
  const { config } = input;
  let payload;
  let envelope: SlackEventEnvelope | null;
  try {
    payload = parseSlackWebhookBody(input.body, { headers: input.headers });
    envelope = parseSlackEventEnvelope(input.body);
  } catch (error) {
    log.warn("inbound webhook body is not valid JSON", { error });
    return new Response("ok");
  }

  if (payload.kind === "url_verification") {
    return new Response(payload.challenge, {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
  }

  if (envelope === null) return new Response("ok");
  const appId = typeof envelope.api_app_id === "string" ? envelope.api_app_id : undefined;
  const botUserId = slackEventBotUserId(envelope);
  const receivingBotUserId = slackEventReceivingBotUserId(envelope);
  const installationTeamId = slackEventInstallationTeamId(envelope);

  const stopped = envelope.event;
  const stoppedChannelId = stopped.channel;
  if (
    config.codeChannels === true &&
    stopped.type === "agent_session_stopped" &&
    typeof stoppedChannelId === "string"
  ) {
    if (isDuplicateEvent(envelope, payload.retry, input.handledEvents)) {
      return new Response("ok");
    }
    const workspaceRequest = buildSlackWorkspaceHandle({
      api: input.api,
      botToken: config.credentials?.botToken,
      installationTeamId,
      teamId: typeof envelope.team_id === "string" ? envelope.team_id : undefined,
    }).request;
    const onEvent = config.onEvent;
    input.waitUntil(
      (async () => {
        if (
          stopped.thread_ts !== undefined &&
          !(await isSlackCodeChannel(stoppedChannelId, workspaceRequest))
        ) {
          if (onEvent === undefined) return;
          await dispatchSlackEvent({
            api: input.api,
            from: input.from,
            resolveSession: input.resolveSession,
            codeChannels: true,
            credentials: config.credentials,
            envelope,
            handler: onEvent,
            installationTeamId,
          });
          return;
        }
        if (!(await cancelledARunningTurn(input.from, stoppedChannelId))) {
          await setSlackCodeChannelStatus(workspaceRequest, stoppedChannelId, "active");
        }
      })().catch((error: unknown) => {
        logError(log, "agent_session_stopped handling failed", error, {
          channelId: stoppedChannelId,
        });
      }),
    );
    return new Response("ok");
  }

  let dispatch: (() => Promise<void>) | null = null;
  let builtinDefault: (() => Promise<void>) | null = null;

  const dispatchInput = (kind: SlackMessageKind, message: SlackMessage) => ({
    api: input.api,
    appId,
    botUserId,
    codeChannelOnly: undefined,
    detectCodeChannels: config.codeChannels === true,
    eventId: envelope.event_id,
    receivingBotUserId,
    from: input.from,
    resolveSession: input.resolveSession,
    credentials: config.credentials,
    installationTeamId,
    kind,
    message,
    received: input.received,
    resolvesTypedInput: config.onAnswers === undefined && config.approvalChannel === undefined,
    threadContext: config.threadContext,
    uploadPolicy: input.uploadPolicy,
    userResolver: input.userResolver,
    conversationKindReader: input.conversationKindReader,
  });
  const dispatchMessage =
    (
      kind: SlackMessageKind,
      message: SlackMessage,
      handler: NonNullable<SlackChannelConfig["onMessage"]>,
      codeChannelOnly?: SlackCodeChannelOnly,
    ) =>
    () =>
      kind === "app_mention" && isHandledMention(message, input.handledEvents)
        ? Promise.resolve()
        : dispatchSlackMessage({ ...dispatchInput(kind, message), codeChannelOnly, handler });

  if (payload.kind === "app_mention" || payload.kind === "direct_message") {
    const kind = payload.kind;
    const message = slackMessageFromWebhookPayload(payload, installationTeamId);
    if (message !== null && !isIgnoredSlackMessage({ appId, botUserId }, message)) {
      const specialized = kind === "app_mention" ? config.onAppMention : config.onDirectMessage;
      const handler = specialized ?? config.onMessage;
      if (handler !== undefined) dispatch = dispatchMessage(kind, message, handler);
      else builtinDefault = dispatchMessage(kind, message, defaultOnMessage);
    }
  }

  const edit = parseMessageEditEvent(envelope);
  if (edit !== null && !isIgnoredSlackMessage({ appId, botUserId }, edit.message)) {
    const dispatchEdit = (handler: NonNullable<SlackChannelConfig["onMessageEdited"]>) => () =>
      dispatchSlackMessage({
        ...dispatchInput(slackEditKind(edit, botUserId), edit.message),
        edit,
        handler: (ctx, message) => handler(ctx, { ...edit, message }),
      });
    if (config.onMessageEdited !== undefined) dispatch = dispatchEdit(config.onMessageEdited);
    else builtinDefault = dispatchEdit(defaultOnMessageEdited(config));
  }

  const onMessage = config.onMessage;
  if (dispatch === null && builtinDefault === null) {
    const message = parseMessageEvent(envelope);
    if (message !== null && !isIgnoredSlackMessage({ appId, botUserId }, message)) {
      if (messageMentionsBot(message, botUserId)) {
        if (message.raw.channel_type !== "im") {
          const handler = config.onAppMention ?? onMessage;
          if (handler !== undefined) dispatch = dispatchMessage("app_mention", message, handler);
          else builtinDefault = dispatchMessage("app_mention", message, defaultOnMessage);
        }
      } else if (onMessage !== undefined) {
        dispatch = dispatchMessage("channel_message", message, onMessage);
      }
    }
  }

  const onEvent = config.onEvent;
  const dispatchOnEvent =
    onEvent === undefined
      ? undefined
      : () =>
          dispatchSlackEvent({
            api: input.api,
            from: input.from,
            resolveSession: input.resolveSession,
            credentials: config.credentials,
            codeChannels: config.codeChannels === true,
            envelope,
            handler: onEvent,
            installationTeamId,
          });

  if (dispatch === null && builtinDefault === null && config.codeChannels === true) {
    const message = parseMessageEvent(envelope);
    if (
      message !== null &&
      message.author?.isBot === false &&
      !isIgnoredSlackMessage({ appId, botUserId }, message) &&
      !isSlackCodeChannelOriginContext(message.raw) &&
      !messageMentionsBot(message, botUserId)
    ) {
      const onAppMention = config.onAppMention;
      if (onAppMention !== undefined) {
        dispatch = dispatchMessage("channel_message", message, onAppMention, {
          otherwise: dispatchOnEvent,
        });
      } else {
        builtinDefault = dispatchMessage("channel_message", message, defaultOnMessage, {});
      }
    }
  }

  dispatch ??= dispatchOnEvent ?? builtinDefault;
  if (dispatch === null) return new Response("ok");

  if (isDuplicateEvent(envelope, payload.retry, input.handledEvents)) return new Response("ok");

  input.waitUntil(dispatch());
  return new Response("ok");
}

function isDuplicateEvent(
  envelope: SlackEventEnvelope,
  retry: { readonly num?: unknown; readonly reason?: unknown } | undefined,
  handledEvents: Set<string>,
): boolean {
  const eventId = envelope.event_id;
  if (!eventId) return false;
  if (handledEvents.has(eventId)) {
    log.warn("received a duplicate event", {
      event_id: eventId,
      event_time: envelope.event_time,
      retry_num: retry?.num ?? "(null)",
      retry_reason: retry?.reason ?? "(null)",
    });
    return true;
  }
  markEventHandled(eventId, handledEvents);
  return false;
}

function isHandledMention(message: SlackMessage, handledEvents: Set<string>): boolean {
  const key = slackMentionKey(message);
  if (handledEvents.has(key)) {
    log.debug("skipped a mention another event already delivered", {
      channel: message.channelId,
      ts: message.ts,
    });
    return true;
  }
  markEventHandled(key, handledEvents);
  return false;
}

const SLACK_SYSTEM_USER_IDS: ReadonlySet<string> = new Set(["USLACK", "USLACKBOT"]);

function isIgnoredSlackMessage(
  identity: { readonly appId: string | undefined; readonly botUserId: string | undefined },
  message: SlackMessage,
): boolean {
  const userId = message.author?.userId;
  if (
    userId !== undefined &&
    (userId === identity.botUserId || SLACK_SYSTEM_USER_IDS.has(userId))
  ) {
    return true;
  }

  return identity.appId !== undefined && message.raw.app_id === identity.appId;
}

function slackEditKind(edit: SlackMessageEdit, botUserId: string | undefined): SlackMessageKind {
  if (edit.message.raw.channel_type === "im") return "direct_message";
  if (messageMentionsBot(edit.message, botUserId) || mentionsBot(edit.previousText, botUserId)) {
    return "app_mention";
  }
  return "channel_message";
}

export async function verifyInbound(
  req: Request,
  credentials: SlackChannelCredentials | undefined,
): Promise<string | null> {
  try {
    return await verifySlackRequest(req, {
      signingSecret:
        credentials?.signingSecret ??
        (credentials?.webhookVerifier ? undefined : process.env.SLACK_SIGNING_SECRET),
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error;
    log.warn("slack inbound verification failed", { error });
    return null;
  }
}

async function cancelledARunningTurn(
  from: ChannelFrom<SlackChannelState>,
  channelId: string,
): Promise<boolean> {
  try {
    const delivery = await from(slackCodeChannelContinuationToken(channelId)).cancel();
    const { outcome } = await delivery.result({ signal: AbortSignal.timeout(10_000) });
    return outcome !== "ignored";
  } catch (error) {
    if (error instanceof SessionNotActiveError) return false;
    throw error;
  }
}
