import type { ChannelContext } from "#shared/channel-context.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext } from "#channel/types.js";
import { registerSlackChannelAttachRuntime } from "#channels/slack/attach-files.js";
import { createSlackFetchFile } from "#channels/slack/attachments.js";
import {
  buildSlackBinding,
  createSlackThreadCache,
  deriveSlackContinuationToken,
  isSlackThreadlessPlaceholderToken,
  slackMultiAppPrefix,
} from "#channels/slack/api.js";
import {
  createDefaultSlackEvents,
  defaultInteractionEvents,
  defaultReceived,
} from "#channels/slack/defaults.js";
import { checkThreadRootGone, withFinalReplyDelivery } from "#channels/slack/reply-delivery.js";
import {
  resolveSlackChannelTransport,
  type SlackTransportOptions,
} from "#channels/slack/transport.js";
import {
  composeInteractionCards,
  composeSlackRenderers,
  composeSlackStatus,
} from "#channels/slack/renderers.js";
import { renderDefaultSlackTaskCard, withTaskCards } from "#channels/slack/task-card.js";
import {
  wrapSlackThreadContext,
  type SlackThreadContextDeliveryState,
} from "#channels/slack/model-context.js";
import { compareSlackTs } from "#channels/slack/thread.js";
import {
  hasActiveStatus,
  markTypingCleared,
  overdueStatusMs,
  refreshActiveStatus,
  settleStatusWrites,
  STATUS_KEEPALIVE_INTERVAL_MS,
  STATUS_SUSPENDED_MAX_REFRESHES,
  stopStatusKeepalive,
} from "#channels/slack/thread-status.js";
import { createSlackConversationKindReader } from "#channels/slack/privacy.js";
import { createSlackUserResolver } from "#channels/slack/user-info.js";
import { receiveOnSlack } from "#channels/slack/dispatch.js";
import { slackUserIdFromAuthContext } from "#channels/slack/auth.js";
import { defineSlackAppManifest } from "#channels/slack/app-manifest.js";
import { handleInteractionPost } from "#channels/slack/interactions.js";
import { mergeUploadPolicy } from "#channel/upload-policy.js";
import { handleEventPost, verifyInbound } from "#channels/slack/webhook.js";
import { withUndeliveredReplyNote } from "#channel/undelivered-reply.js";
import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { maxBytesOf } from "#attachments/limited-read.js";
import { slackConversationSpace } from "#channels/slack/space.js";
import { sessionTables, snapshotOf } from "#protocol/session-projection/session-view.js";
import { isCompiledChannel, setChannelBuildMetadata } from "#channel/compiled-channel.js";
import type {
  SlackAnswerContext,
  SlackAnswerResult,
  SlackChannel,
  SlackChannelConfig,
  SlackChannelContext,
  SlackChannelCredentials,
  SlackChannelState,
  SlackEventContext,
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
  options: {
    readonly multiApp: boolean;
    readonly sessionKey: SlackChannelConfig["sessionKey"];
  },
): SlackChannelContext {
  const { thread, slack } = buildSlackBinding({
    api,
    ...(state.appId && { appId: state.appId }),
    ...(unfurls !== undefined && { unfurls }),
    botToken: credentials?.botToken,
    channelId: state.channelId ?? "",
    threadTs: state.threadTs ?? "",
    codeChannel: state.codeChannel === true,
    replyThreadTs: () => state.replyThreadTs ?? undefined,
    installationTeamId: state.installationTeamId ?? undefined,
    teamId: state.teamId ?? undefined,
    onThreadTsChanged(ts) {
      const previousThreadTs = state.threadTs ?? "";
      state.threadTs = ts;
      markTypingCleared(state);
      if (state.channelId) {
        const currentToken = session.continuation?.token;
        const isDirectMessage = state.spaceType === "direct" || state.channelId.startsWith("D");
        const multiApp =
          options.multiApp && state.appId && state.installationTeamId
            ? { appId: state.appId, installationTeamId: state.installationTeamId }
            : undefined;
        const previousDefault = deriveSlackContinuationToken({
          channelId: state.channelId,
          codeChannel: state.codeChannel === true,
          isDirectMessage,
          ...(multiApp !== undefined && { multiApp }),
          sessionKey: options.sessionKey,
          threadTs: previousThreadTs,
          userId: state.triggeringUserId,
        });
        const shouldAlias =
          typeof options.sessionKey !== "function" ||
          currentToken === undefined ||
          currentToken === previousDefault ||
          (previousThreadTs === "" &&
            isSlackThreadlessPlaceholderToken(
              currentToken,
              state.channelId,
              multiApp === undefined ? "" : slackMultiAppPrefix(multiApp),
            ));
        if (shouldAlias) {
          session.continuation?.alias(
            deriveSlackContinuationToken({
              channelId: state.channelId,
              codeChannel: state.codeChannel === true,
              isDirectMessage,
              ...(multiApp !== undefined && { multiApp }),
              sessionKey: options.sessionKey,
              threadTs: ts,
              userId: state.triggeringUserId,
            }),
          );
        }
      }
    },
    threadRootGone: () => checkThreadRootGone({ slack, state }),
    onPosted() {
      state.postedInThread = true;
      markTypingCleared(state);
    },
    onSessionStatus(status) {
      state.agentSessionStatus = status === "active" ? null : { atMs: Date.now(), status };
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
  const api = resolveSlackChannelTransport(config.api);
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
  const renderers = config.renderers ?? [];
  const interactionCard = composeInteractionCards(renderers);
  const status = renderers.some((renderer) => renderer.status !== undefined)
    ? composeSlackStatus(renderers)
    : undefined;
  const rendering = composeSlackRenderers(renderers, {
    events: {
      ...createDefaultSlackEvents(status),
      ...defaultInteractionEvents(config.approvalChannel, interactionCard, status),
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
        await renderTurnSettled?.(event, ctx);
      },
    },
    rendering.taskCard,
    status,
  );

  const handledEvents = new Set<string>();

  const channel = defineChannel<
    SlackChannelState,
    SlackChannelContext,
    SlackReceiveTarget,
    SlackInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    preserveAuthAttributes: config.preserveAuthAttributes ?? ["action_token"],
    uploadPolicy: config.uploadPolicy,
    state: {
      channelId: null as string | null,
      threadTs: null as string | null,
      teamId: null as string | null,
      appId: null as string | null,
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
        ...(state.codeChannel === true &&
          typeof state.replyThreadTs === "string" &&
          state.replyThreadTs !== "" && { replyThreadTs: state.replyThreadTs }),
        ...(state.postedInThread === true && { postedInThread: true }),
      };
    },
    audience: ({ state }) => state.audience ?? "unknown",
    space: ({ state }) => slackConversationSpace(state),

    context(state, session) {
      return rebuildSlackContext(state, session, api, config.credentials, config.unfurls, {
        multiApp: config.multiApp === true,
        sessionKey: config.sessionKey,
      });
    },

    deliver(
      payload,
      channel: SlackChannelContext & { readonly session: ChannelContext["session"] },
    ) {
      recordSlackPrincipal(
        channel.state,
        payload.auth !== undefined ? payload.auth : channel.session.auth.current,
        payload,
      );
      followReplyThread(channel.state, payload);
      followTriggeringMessage(channel.state, payload);
      followQuietTurn(channel.state, payload);
      const withThreadContext = applySlackThreadContext(channel.state, payload);
      return withUndeliveredReplyNote(channel.state, withThreadContext, "Slack");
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
        multiApp: config.multiApp === true,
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
    channel.adapter.close = (state) => {
      stopStatusKeepalive(state as SlackChannelState, { close: true });
    };
    channel.adapter.settle = (state) => settleStatusWrites(state as SlackChannelState);
    channel.adapter.statusKeepalive = {
      firstRefreshMs: (state) => overdueStatusMs(state as SlackChannelState),
      intervalMs: STATUS_KEEPALIVE_INTERVAL_MS,
      maxRefreshes: STATUS_SUSPENDED_MAX_REFRESHES,
      refresh: (ctx, turn) =>
        refreshActiveStatus(
          ctx as SlackEventContext,
          status,
          turn && { turnId: turn.turnId, view: snapshotOf(turn.view) },
        ),
      shouldRefresh: (state) => hasActiveStatus(state as SlackChannelState),
    };
  }
  registerSlackChannelAttachRuntime(channel, {
    api,
    credentials: config.credentials,
  });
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

function applySlackThreadContext<T extends ChannelDelivery<SlackChannelState>>(
  state: SlackChannelState,
  payload: T,
): T {
  const internalState = state as SlackChannelState & SlackThreadContextDeliveryState;
  const stamped = payload.state as
    | (Partial<SlackChannelState> & SlackThreadContextDeliveryState)
    | undefined;
  const pending = stamped?.pendingThreadContext ?? internalState.pendingThreadContext;
  if (
    (stamped?.pendingThreadContext !== undefined && stamped.pendingThreadContext !== null) ||
    (internalState.pendingThreadContext !== undefined &&
      internalState.pendingThreadContext !== null)
  ) {
    internalState.pendingThreadContext = null;
  }
  if (payload.message === undefined) return payload;
  const lastDeliveredTs = internalState.lastDeliveredMessageTs ?? null;
  const unseen =
    pending?.filter(
      (entry) => lastDeliveredTs === null || compareSlackTs(entry.ts, lastDeliveredTs) > 0,
    ) ?? [];
  const block = wrapSlackThreadContext(unseen.map((entry) => entry.text));
  const messageTs = stamped?.triggeringMessageTs ?? state.triggeringMessageTs;
  let newestTs = lastDeliveredTs;
  for (const entry of unseen) {
    if (newestTs === null || compareSlackTs(entry.ts, newestTs) > 0) newestTs = entry.ts;
  }
  if (
    typeof messageTs === "string" &&
    (newestTs === null || compareSlackTs(messageTs, newestTs) > 0)
  ) {
    newestTs = messageTs;
  }
  if (newestTs !== lastDeliveredTs) internalState.lastDeliveredMessageTs = newestTs;
  if (block === undefined) return payload;
  return { ...payload, message: prependSlackThreadContext(payload.message, block) };
}

function prependSlackThreadContext(message: MessageContent, block: string): MessageContent {
  if (typeof message === "string") return `${block}\n\n${message}`;
  if (message.length === 0) return block;
  const [first, ...rest] = message;
  if (first?.type === "text") {
    return [{ ...first, text: `${block}\n\n${first.text}` }, ...rest];
  }
  return [{ text: block, type: "text" }, ...message];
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
