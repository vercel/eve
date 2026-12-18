import type { ChannelContext } from "#shared/channel-context.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createSlackFetchFile } from "#channels/slack/attachments.js";
import {
  buildSlackBinding,
  createSlackThreadCache,
  slackContinuationToken,
} from "#channels/slack/api.js";
import {
  defaultEvents,
  defaultInteractionEvents,
  defaultReceived,
} from "#channels/slack/defaults.js";
import { checkThreadRootGone, withFinalReplyDelivery } from "#channels/slack/reply-delivery.js";
import {
  resolveSlackTransportOptions,
  type SlackTransportOptions,
} from "#channels/slack/transport.js";
import { composeInteractionCards, composeSlackRenderers } from "#channels/slack/renderers.js";
import { renderDefaultSlackTaskCard, withTaskCards } from "#channels/slack/task-card.js";
import { stopStatusKeepalive } from "#channels/slack/thread-status.js";
import { createSlackConversationKindReader } from "#channels/slack/privacy.js";
import { createSlackUserResolver } from "#channels/slack/user-info.js";
import { receiveOnSlack } from "#channels/slack/dispatch.js";
import { slackUserIdFromAuthContext } from "#channels/slack/auth.js";
import { ANONYMOUS_PRINCIPAL, principalOf } from "#kernel/principal.js";
import { defineSlackAppManifest } from "#channels/slack/app-manifest.js";
import { handleInteractionPost } from "#channels/slack/interactions.js";
import { mergeUploadPolicy } from "#channel/upload-policy.js";
import { handleEventPost, verifyInbound } from "#channels/slack/webhook.js";
import { withUndeliveredReplyNote } from "#channel/undelivered-reply.js";
import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { maxBytesOf } from "#attachments/limited-read.js";
import { slackConversationSpace } from "#channels/slack/space.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { isCompiledChannel, setChannelBuildMetadata } from "#channel/compiled-channel.js";
import type {
  SlackAnswerContext,
  SlackAnswerResult,
  SlackChannel,
  SlackChannelConfig,
  SlackChannelContext,
  SlackChannelCredentials,
  SlackChannelState,
  SlackReceiveTarget,
  SlackInstrumentationMetadata,
} from "#channels/slack/types.js";

export type * from "#channels/slack/types.js";

function rebuildSlackContext(
  state: SlackChannelState,
  session: ChannelContext,
  api: SlackTransportOptions | undefined,
  credentials: SlackChannelCredentials | undefined,
  unfurls: SlackChannelConfig["unfurls"],
): SlackChannelContext {
  const { thread, slack } = buildSlackBinding({
    api,
    ...(unfurls !== undefined && { unfurls }),
    botToken: credentials?.botToken,
    channelId: state.channelId ?? "",
    threadTs: state.threadTs ?? "",
    codeChannel: state.codeChannel === true,
    replyThreadTs: () => state.replyThreadTs ?? undefined,
    installationTeamId: state.installationTeamId ?? undefined,
    teamId: state.teamId ?? undefined,
    onThreadTsChanged(ts) {
      state.threadTs = ts;
      if (state.channelId) {
        session.continuation?.alias(
          slackContinuationToken({ channelId: state.channelId, threadTs: ts }),
        );
      }
    },
    threadRootGone: () => checkThreadRootGone({ slack, state }),
    onPosted() {
      state.postedInThread = true;
    },
  });
  return { thread, slack, state };
}

/**
 * Slack channel factory. Wires up the webhook route, message dispatch,
 * interaction handling, and eve's default rendering: the `Thinking...`
 * acknowledgement, status lines, replies, questions, sign-ins, errors, and a
 * live task card for each turn that starts tasks. Message hooks decide whether
 * and how to dispatch; `renderers` wrap the default rendering without
 * replacing it.
 */
export function slackChannel(config: SlackChannelConfig = {}): SlackChannel {
  const api = resolveSlackTransportOptions(config.api);
  const uploadPolicy = mergeUploadPolicy(config.uploadPolicy);
  const usersOption = config.messageContext?.users;
  const userResolver = createSlackUserResolver(usersOption);
  const conversationKindReader = createSlackConversationKindReader();
  const threadCache = createSlackThreadCache();
  const slackFetchFile = createSlackFetchFile({
    api,
    botToken: config.credentials?.botToken,
    maxBytes: maxBytesOf(uploadPolicy),
  });
  const onAnswers = config.onAnswers ?? defaultOnAnswers;
  const interactionCard = composeInteractionCards(config.renderers ?? []);
  const rendering = composeSlackRenderers(config.renderers ?? [], {
    events: {
      ...defaultEvents,
      ...defaultInteractionEvents(config.approvalChannel, interactionCard),
    },
    received: defaultReceived,
    taskCard: renderDefaultSlackTaskCard,
  });
  const renderTurnStarted = rendering.events["turn.started"];
  const renderCallSettled = rendering.events["call.settled"];
  const renderTurnSettled = rendering.events["turn.settled"];
  const events = withTaskCards(
    {
      ...rendering.events,
      "content.completed": withFinalReplyDelivery(rendering.events["content.completed"]),
      async "turn.started"(event, ctx) {
        const { channel } = ctx;
        const triggeringUserId = slackUserIdFromAuthContext(ctx.session.auth.current);
        if (triggeringUserId !== undefined) {
          channel.state.triggeringUserId = triggeringUserId;
        }
        if (channel.state.pendingReplyThreadTs !== undefined) {
          channel.state.replyThreadTs = channel.state.pendingReplyThreadTs;
          channel.state.pendingReplyThreadTs = undefined;
        }
        channel.state.quietStatus = channel.state.pendingQuietTurn === true;
        channel.state.pendingQuietTurn = null;
        await renderTurnStarted?.(event, ctx);
      },
      async "call.settled"(event, ctx) {
        const settled = sessionTables(ctx.view).calls[event.data.callId];
        if (settled === undefined || settled.capability.hidden !== true) {
          ctx.channel.state.quietStatus = null;
        }
        await renderCallSettled?.(event, ctx);
      },
      async "turn.settled"(event, ctx) {
        ctx.channel.state.quietStatus = null;
        ctx.channel.state.pendingQuietTurn = null;
        ctx.channel.state.actionToken = null;
        ctx.channel.state.turnActionToken = null;
        await renderTurnSettled?.(event, ctx);
      },
    },
    rendering.taskCard,
  );

  const handledEvents = new Set<string>();

  const channel = defineChannel<
    SlackChannelState,
    SlackChannelContext,
    SlackReceiveTarget,
    SlackInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    uploadPolicy: config.uploadPolicy,
    state: {
      channelId: null as string | null,
      threadTs: null as string | null,
      teamId: null as string | null,
      installationTeamId: null as string | null,
      triggeringUserId: null,
      triggeringMessageTs: null,
      pendingToolCallMessage: null,
      pendingAuthMessageTs: {},
      interactionCards: [],
      slackUsersByPrincipal: {},
    },
    fetchFile: slackFetchFile,
    metadata(state): SlackInstrumentationMetadata {
      return {
        channelId: state.channelId,
        teamId: state.teamId,
        threadTs: state.threadTs,
        triggeringUserId: state.triggeringUserId ?? null,
        installationTeamId: state.installationTeamId ?? null,
        triggeringMessageTs: state.triggeringMessageTs ?? null,
        ...(state.codeChannel === true && { codeChannel: true }),
      };
    },
    audience: ({ state }) => state.audience ?? "unknown",
    space: ({ state }) => slackConversationSpace(state),

    context(state, session) {
      return rebuildSlackContext(state, session, api, config.credentials, config.unfurls);
    },

    deliver(
      payload,
      channel: SlackChannelContext & { readonly session: ChannelContext["session"] },
    ) {
      const caller = payload.auth !== undefined ? payload.auth : channel.session.auth.current;
      recordSlackPrincipal(channel.state, caller, payload);
      followActionToken(channel.state, channel.session.auth.current, caller, payload);
      followReplyThread(channel.state, payload);
      followTriggeringMessage(channel.state, payload);
      followQuietTurn(channel.state, payload);
      return withUndeliveredReplyNote(channel.state, payload, "Slack");
    },

    routes: [
      POST<SlackChannelState>(config.route ?? "/eve/v1/slack", async (req, args) => {
        const { waitUntil } = args;
        const { from, resolveSession } = args;
        let body: string | null;
        try {
          body = await verifyInbound(req, config.credentials);
        } catch (error) {
          if (!(error instanceof WebhookBodyTooLargeError)) throw error;
          return new Response("payload too large", { status: 413 });
        }
        if (body === null) return new Response("unauthorized", { status: 401 });

        const contentType = req.headers.get("content-type") ?? "";
        if (contentType.includes("application/x-www-form-urlencoded")) {
          return handleInteractionPost(
            body,
            { from, resolveSession, waitUntil },
            { api, config, onAnswers },
          );
        }
        return handleEventPost({
          api,
          body,
          from,
          resolveSession,
          waitUntil,
          config,
          received: rendering.received,
          userResolver,
          conversationKindReader,
          threadCache,
          uploadPolicy,
          handledEvents,
          headers: req.headers,
        });
      }),
    ],

    receive(input, { from }) {
      return receiveOnSlack(input, {
        from,
        api,
        codeChannels: config.codeChannels === true,
        credentials: config.credentials,
      });
    },

    events,
  });
  const credentials = config.credentials as { readonly vercelConnect?: unknown } | undefined;
  const manifest = defineSlackAppManifest({
    botName: config.botName,
    codeChannels: config.codeChannels === true,
    users: userResolver !== undefined,
    userEmails: typeof usersOption === "object" && usersOption.email === true,
  });
  setChannelBuildMetadata(channel, (channelName) => ({
    externalCredentials: credentials?.vercelConnect,
    manifest: manifest.build(channelName),
  }));
  if (isCompiledChannel(channel)) {
    channel.adapter.preserveTurnAuth = (auth, state, previousAuth) =>
      preserveSlackActionToken(auth, state as SlackChannelState, previousAuth);
    channel.adapter.close = (state) => {
      stopStatusKeepalive(state as SlackChannelState, { close: true });
    };
  }
  return channel;
}

function defaultOnAnswers(ctx: SlackAnswerContext): SlackAnswerResult {
  return { auth: ctx.defaultAuth };
}

function followReplyThread(state: SlackChannelState, payload: ChannelDelivery<unknown>): void {
  if (payload.message === undefined || state.codeChannel !== true) return;
  const stamped = payload.state as Partial<SlackChannelState> | undefined;
  state.pendingReplyThreadTs = stamped?.replyThreadTs ?? null;
}

function followQuietTurn(state: SlackChannelState, payload: ChannelDelivery<unknown>): void {
  if (payload.message === undefined) return;
  const quiet = (payload.state as Partial<SlackChannelState> | undefined)?.quiet === true;
  state.pendingQuietTurn = quiet && state.pendingQuietTurn !== false;
  if (!quiet) state.quietStatus = null;
}

function followTriggeringMessage(
  state: SlackChannelState,
  payload: ChannelDelivery<unknown>,
): void {
  if (payload.message === undefined) return;
  const stamped = (payload.state as Partial<SlackChannelState> | undefined)?.triggeringMessageTs;
  if (typeof stamped === "string") state.triggeringMessageTs = stamped;
}

function followActionToken(
  state: SlackChannelState,
  turnOwner: SessionAuthContext | null,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<SlackChannelState>,
): void {
  if (payload.message === undefined) return;
  const stamped = (payload.state as Partial<SlackChannelState> | undefined)?.actionToken;
  state.actionToken = null;
  if (stamped == null || caller == null) return;
  const principal = principalOf(caller);
  if (principal === ANONYMOUS_PRINCIPAL) return;
  const ownerPrincipal = principalOf(turnOwner);
  if (ownerPrincipal !== ANONYMOUS_PRINCIPAL && ownerPrincipal !== principal) return;
  state.turnActionToken = { ...stamped, principal };
}

function preserveSlackActionToken(
  auth: SessionAuthContext | null | undefined,
  state: SlackChannelState,
  previousAuth?: SessionAuthContext | null,
): SessionAuthContext | null | undefined {
  if (auth == null) return auth;
  const principal = principalOf(auth);
  if (principal === ANONYMOUS_PRINCIPAL) return auth;
  const saved = state.turnActionToken;
  if (saved != null && principal === saved.principal) {
    if (Object.hasOwn(auth.attributes, saved.attribute)) return auth;
    const current = previousAuth?.attributes[saved.attribute];
    const token = typeof current === "string" && current.length > 0 ? current : saved.token;
    return {
      ...auth,
      attributes: { ...auth.attributes, [saved.attribute]: token },
    };
  }
  if (previousAuth == null || principalOf(previousAuth) !== principal) return auth;
  for (const [key, value] of Object.entries(previousAuth.attributes)) {
    if (
      typeof value === "string" &&
      value.length > 0 &&
      (key === "action_token" || /action[-_]?token/iu.test(key)) &&
      !Object.hasOwn(auth.attributes, key)
    ) {
      return { ...auth, attributes: { ...auth.attributes, [key]: value } };
    }
  }
  return auth;
}

function recordSlackPrincipal(
  state: SlackChannelState,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<SlackChannelState>,
): void {
  if (caller === null) return;
  const stamped = payload.state?.triggeringUserId;
  const slackUserId =
    slackUserIdFromAuthContext(caller) ?? (typeof stamped === "string" ? stamped : undefined);
  if (slackUserId === undefined) return;
  state.slackUsersByPrincipal = {
    ...state.slackUsersByPrincipal,
    [caller.principalId]: slackUserId,
  };
}
