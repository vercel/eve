import { createHash } from "node:crypto";

import { createBackgroundWork } from "#channel/background-work.js";
import { startsNewAddress, type StartsNewAddressOption } from "#channel/channel-address.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import { applyResolvedSessionKey } from "#channel/continuation-token.js";
import { toSessionSendOptions } from "#channel/session.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { UploadPolicy } from "#channel/upload-policy.js";
import { normalizeChannelAudience, type ChannelAudience } from "#shared/channel-audience.js";
import type { Delivery } from "#shared/delivery.js";
import { buildSlackTurnMessage, collectInboundFileParts } from "#channels/slack/attachments.js";
import {
  buildSlackBinding,
  buildSlackWorkspaceHandle,
  deriveSlackContinuationToken,
  ensureSlackMultiAppToken,
  fetchSlackFileInfo,
  fetchSlackThreadWindow,
  slackCodeChannelContinuationToken,
  slackSessionToken,
  type SlackMultiAppIdentity,
  type SlackThreadCache,
} from "#channels/slack/api.js";
import { slackUserIdFromAuthContext } from "#channels/slack/auth.js";
import { defaultSlackAuth } from "#channels/slack/defaults.js";
import {
  createSlackCodeChannel,
  isSlackCodeChannel,
  type SlackRequest,
} from "#channels/slack/code-channel.js";
import type {
  SlackEventEnvelope,
  SlackMessage,
  SlackMessageEdit,
} from "#channels/slack/inbound.js";
import {
  formatSlackThreadMessage,
  slackModelTurn,
  type SlackPendingThreadContextMessage,
  type SlackThreadContextDeliveryState,
} from "#channels/slack/model-context.js";
import type {
  SlackConversationKind,
  SlackConversationKindReader,
} from "#channels/slack/privacy.js";
import {
  bindSlackSessionOperations,
  withSlackResponder,
  type SlackSendOptions,
  type SlackSessionOperations,
} from "#channels/slack/session-operations.js";
import {
  loadThreadContextMessages,
  type LoadThreadContextMessagesOptions,
} from "#channels/slack/thread.js";
import {
  resolveSlackUsers,
  withSlackUserInfo,
  type SlackUserResolver,
} from "#channels/slack/user-info.js";
import type {
  SlackChannelConfig,
  SlackChannelCredentials,
  SlackChannelState,
  SlackCodeChannelTarget,
  SlackContext,
  SlackDelivery,
  SlackInboundEventContext,
  SlackInboundMessageContext,
  SlackInboundResult,
  SlackMessageKind,
  SlackOpenCodeChannelOptions,
  SlackOpenedCodeChannel,
  SlackReceiveTarget,
  SlackSessionTarget,
  SlackThread,
} from "#channels/slack/types.js";
import type { SlackRenderChain } from "#channels/slack/renderers.js";
import type { SlackTransportOptions } from "#channels/slack/transport.js";
import type { GenericReceiveInput } from "#shared/channel-definition.js";
import { createLogger, logError } from "#context/logging.js";

const log = createLogger("slack.dispatch");
const PRIVATE_SLACK_RUN_TITLE = "Private message";

export type { SlackMessageKind };

export function mentionsBot(text: string | undefined, botUserId: string | undefined): boolean {
  return (
    botUserId !== undefined &&
    text !== undefined &&
    (text.includes(`<@${botUserId}>`) || text.includes(`<@${botUserId}|`))
  );
}

export function messageMentionsBot(message: SlackMessage, botUserId: string | undefined): boolean {
  return mentionsBot(
    typeof message.raw.text === "string" ? message.raw.text : undefined,
    botUserId,
  );
}

export function slackMentionKey(
  message: SlackMessage,
  multiAppIdentity?: { readonly appId: string; readonly installationTeamId: string },
): string {
  const base = `slack-mention:${message.channelId}:${message.ts}`;
  if (multiAppIdentity === undefined) return base;
  return `app:${encodeURIComponent(multiAppIdentity.appId)}:${encodeURIComponent(multiAppIdentity.installationTeamId)}:${base}`;
}

export interface SlackCodeChannelOnly {
  readonly otherwise?: () => Promise<void>;
}

export async function dispatchSlackMessage(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly appId: string | undefined;
  readonly botUserId: string | undefined;
  readonly codeChannelOnly: SlackCodeChannelOnly | undefined;
  readonly detectCodeChannels: boolean;
  readonly eventId?: string;
  readonly receivingBotUserId: string | undefined;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly credentials: SlackChannelCredentials | undefined;
  readonly handler: NonNullable<SlackChannelConfig["onMessage"]>;
  readonly installationTeamId: string | undefined;
  readonly kind: SlackMessageKind;
  readonly message: SlackMessage;
  readonly multiApp?: boolean;
  readonly edit?: SlackMessageEdit;
  readonly received: SlackRenderChain["received"];
  readonly resolvesTypedInput: boolean;
  readonly sessionKey?: SlackChannelConfig["sessionKey"];
  readonly threadContext: LoadThreadContextMessagesOptions | undefined;
  readonly threadCache?: SlackThreadCache;
  readonly uploadPolicy: UploadPolicy;
  readonly userResolver: SlackUserResolver | undefined;
  readonly conversationKindReader: SlackConversationKindReader;
}): Promise<void> {
  const { edit } = input;
  const multiApp = input.multiApp === true;
  if (multiApp && (!input.appId || !input.installationTeamId)) {
    log.warn("dropped Slack message: multiApp mode requires api_app_id and installation team id", {
      channelId: input.message.channelId,
      hasAppId: Boolean(input.appId),
      hasInstallationTeamId: Boolean(input.installationTeamId),
    });
    return;
  }
  const multiAppIdentity =
    multiApp && input.appId && input.installationTeamId
      ? { appId: input.appId, installationTeamId: input.installationTeamId }
      : undefined;
  const request = buildSlackWorkspaceHandle({
    api: input.api,
    appId: input.appId,
    botToken: input.credentials?.botToken,
    installationTeamId: input.installationTeamId,
    teamId: input.message.teamId,
  }).request;
  const userLookup = {
    ...(input.appId !== undefined && { appId: input.appId }),
    request,
    teamId: input.installationTeamId ?? input.message.teamId,
  };
  let conversationInfo: ReturnType<typeof request> | undefined;
  const conversationRequest: typeof request = (operation, body) =>
    operation === "conversations.info"
      ? (conversationInfo ??= request(operation, body))
      : request(operation, body);
  let resolvedMessage: Promise<SlackMessage> | undefined;
  const resolveMessage = () =>
    (resolvedMessage ??=
      input.userResolver === undefined
        ? Promise.resolve(input.message)
        : withSlackUserInfo(input.message, input.userResolver, userLookup));
  const codeChannelLookup =
    input.detectCodeChannels && input.kind !== "direct_message"
      ? isSlackCodeChannel(input.message.channelId, conversationRequest)
      : Promise.resolve(false);
  const [message, codeChannel] = await Promise.all([
    input.kind === "channel_message" || edit !== undefined
      ? Promise.resolve(input.message)
      : input.codeChannelOnly === undefined
        ? resolveMessage()
        : codeChannelLookup.then((isCodeChannel) =>
            isCodeChannel ? resolveMessage() : input.message,
          ),
    codeChannelLookup,
  ]);
  const author = message.author;
  if (!codeChannel && input.codeChannelOnly !== undefined) {
    await input.codeChannelOnly.otherwise?.();
    return;
  }
  const threadTs = codeChannel ? "" : input.message.threadTs;
  const isThreadReply = input.message.threadTs !== input.message.ts;
  const replyThreadTs = codeChannel && isThreadReply ? input.message.threadTs : null;
  if (
    input.sessionKey === "speaker" &&
    input.kind !== "direct_message" &&
    (!author?.userId || author.userId.length === 0)
  ) {
    log.warn("dropped Slack message: sessionKey speaker mode requires author user id", {
      channelId: input.message.channelId,
    });
    return;
  }
  const logicalDefaultKey = deriveSlackContinuationToken({
    channelId: input.message.channelId,
    codeChannel,
    isDirectMessage: input.kind === "direct_message",
    sessionKey: input.sessionKey,
    threadTs,
    userId: author?.userId,
  });
  const logicalToken = applyResolvedSessionKey(
    typeof input.sessionKey === "function"
      ? await input.sessionKey({
          appId: input.appId,
          channelId: input.message.channelId,
          codeChannel,
          defaultKey: logicalDefaultKey,
          installationTeamId: input.installationTeamId,
          kind: input.kind,
          message,
          teamId: input.message.teamId,
          threadTs,
        })
      : undefined,
    logicalDefaultKey,
  );
  const continuationToken =
    multiAppIdentity === undefined
      ? logicalToken
      : ensureSlackMultiAppToken(logicalToken, multiAppIdentity);
  const channelState: SlackChannelState = {
    appId: input.appId ?? null,
    channelId: input.message.channelId,
    installationTeamId: input.installationTeamId ?? null,
    teamId: input.message.teamId ?? null,
    threadTs: threadTs || null,
    triggeringMessageTs: input.message.ts,
    triggeringUserId: author?.userId ?? null,
    ...(codeChannel && { codeChannel: true, replyThreadTs }),
    ...(edit !== undefined && { quiet: true }),
  };
  const { thread, slack } = buildSlackBinding({
    api: input.api,
    appId: input.appId,
    botToken: input.credentials?.botToken,
    botUserId: input.botUserId,
    channelId: input.message.channelId,
    threadTs,
    codeChannel,
    replyThreadTs: () => replyThreadTs ?? undefined,
    threadHasReplies: isThreadReply,
    installationTeamId: input.installationTeamId,
    teamId: input.message.teamId,
    threadCache: input.threadCache,
    onSessionStatus(status) {
      channelState.agentSessionStatus = status === "active" ? null : { atMs: Date.now(), status };
    },
  });
  const sessionDefaultAuth = defaultSlackAuth(message, { slack, thread });
  const sessionOperations = bindSlackSessionOperations({
    address: continuationToken,
    defaultAuth: sessionDefaultAuth,
    from: input.from,
    resolveSession: input.resolveSession,
    state: channelState,
  });
  let conversationKind: Promise<SlackConversationKind> | undefined;
  const readConversationKind = () =>
    (conversationKind ??= input.conversationKindReader({
      ...(input.appId !== undefined && { appId: input.appId }),
      channelId: input.message.channelId,
      raw: input.message.raw,
      request: conversationRequest,
      teamId: input.installationTeamId ?? input.message.teamId,
    }));
  const isDMOrPrivateChannel = async () => (await readConversationKind()).isPrivate;
  const openCodeChannel = async (options: SlackOpenCodeChannelOptions = {}) => {
    if (!input.detectCodeChannels) {
      throw new Error(
        "ctx.openCodeChannel(): set `codeChannels: true` on slackChannel() to open code channels.",
      );
    }
    if (codeChannel) {
      throw new Error("ctx.openCodeChannel(): this message is already in a code channel.");
    }
    return await openCodeChannelFromMessage({
      ...(input.appId !== undefined && { appId: input.appId }),
      defaultAuth: sessionDefaultAuth,
      from: input.from,
      installationTeamId: input.installationTeamId,
      message: input.message,
      ...(multiAppIdentity !== undefined && { multiApp: multiAppIdentity }),
      name: options.name,
      request,
      resolveSession: input.resolveSession,
    });
  };
  const isMentionedNow =
    (input.kind === "app_mention" && edit === undefined) ||
    messageMentionsBot(input.message, input.botUserId);
  const isBotMentioned = isMentionedNow || mentionsBot(edit?.previousText, input.botUserId);

  if (edit !== undefined && (await sessionOperations.resolveSession()) === undefined) return;
  const hookMessage = edit === undefined ? message : await resolveMessage();
  const ctx: SlackInboundMessageContext = {
    ...sessionOperations,
    ...(edit !== undefined && { edit: { ...edit, message: hookMessage } }),
    isBotMentioned: () => isBotMentioned,
    isDMOrPrivateChannel,
    isSubscribed: async () => (await sessionOperations.resolveSession()) !== undefined,
    openCodeChannel,
    slack,
    thread,
  };

  const acknowledgeFirst = input.kind !== "channel_message" && !codeChannel && edit === undefined;
  const acknowledged = acknowledgeFirst
    ? acknowledgeMessage(input.received, input.message, { slack, thread })
    : undefined;
  let result;
  try {
    result = await input.handler(ctx, hookMessage);
  } catch (error) {
    logError(log, `${edit === undefined ? input.kind : "message edit"} handler failed`, error, {
      channelId: input.message.channelId,
    });
  }
  if (result === null || result === undefined) {
    if (acknowledged !== undefined) {
      await acknowledged;
      await thread.startTyping();
    }
    return;
  }
  if (edit === undefined && result.status === "deferred") channelState.quiet = true;
  const acknowledgedBeforeSend =
    acknowledged === undefined && channelState.quiet !== true
      ? acknowledgeMessage(input.received, input.message, { slack, thread })
      : undefined;

  await deliverSlackMessage({
    ...(multiAppIdentity !== undefined && { multiAppIdentity }),
    startsThread:
      !codeChannel &&
      !isThreadReply &&
      edit === undefined &&
      (input.kind === "app_mention" || input.kind === "direct_message"),
    acknowledged: acknowledgedBeforeSend,
    applyConversationKind: ({ isPrivate, spaceType, visibility }) => {
      channelState.audience = input.kind === "direct_message" || isPrivate ? "private" : "public";
      if (spaceType !== undefined) channelState.spaceType = spaceType;
      if (visibility !== undefined) channelState.spaceVisibility = visibility;
    },
    botUserId: input.receivingBotUserId,
    conversationKind: readConversationKind(),
    credentials: input.credentials,
    eventId: input.eventId,
    kind: input.kind,
    isMentioned: isMentionedNow,
    message: resolveMessage(),
    rawMessage: input.message,
    edit,
    resolvesTypedInput: input.resolvesTypedInput,
    result,
    sessionOperations,
    setPendingThreadContext: (entries) => {
      (channelState as SlackChannelState & SlackThreadContextDeliveryState).pendingThreadContext =
        entries;
    },
    thread,
    threadContext: input.threadContext,
    uploadPolicy: input.uploadPolicy,
    users: input.userResolver && { resolver: input.userResolver, ...userLookup },
  });
  await acknowledged;
}

export async function openCodeChannelFromMessage(input: {
  readonly appId?: string;
  readonly defaultAuth: SessionAuthContext | null;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly installationTeamId: string | undefined;
  readonly message: SlackMessage;
  readonly multiApp?: SlackMultiAppIdentity;
  readonly name: string | undefined;
  readonly request: SlackRequest;
  readonly resolveSession: ChannelResolveSession;
}): Promise<SlackOpenedCodeChannel> {
  const opened = await openSlackCodeChannel({
    ...(input.appId !== undefined && { appId: input.appId }),
    auth: input.defaultAuth,
    installationTeamId: input.installationTeamId,
    ...(input.multiApp !== undefined && { multiApp: input.multiApp }),
    name: input.name,
    originChannelId: input.message.channelId,
    originTs: input.message.ts,
    request: input.request,
    teamId: input.message.teamId,
    triggeringUserId: input.message.author?.userId,
  });
  const operations = bindSlackSessionOperations({
    address: opened.address,
    defaultAuth: opened.auth,
    from: input.from,
    resolveSession: input.resolveSession,
    state: opened.state,
  });
  const moved = <T extends { readonly auth?: SessionAuthContext | null }>(options: T | undefined) =>
    options?.auth ? { ...options, auth: codeChannelAuth(options.auth, opened.channelId) } : options;
  return {
    ...operations,
    channelId: opened.channelId,
    send: (message, options) => operations.send(message, moved(options)),
    respond: (inputResponses, options) => operations.respond(inputResponses, moved(options)),
  };
}

export async function acknowledgeMessage(
  received: SlackRenderChain["received"],
  message: SlackMessage,
  channel: SlackContext,
): Promise<void> {
  try {
    await received(message, channel);
  } catch (error) {
    logError(log, "received renderer failed", error, { channelId: message.channelId });
  }
}

export async function dispatchSlackEvent(input: {
  readonly api: SlackTransportOptions | undefined;
  readonly appId?: string;
  readonly from: ChannelFrom<SlackChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly credentials: SlackChannelCredentials | undefined;
  readonly envelope: SlackEventEnvelope;
  readonly codeChannels: boolean;
  readonly multiApp?: boolean;
  readonly handler: NonNullable<SlackChannelConfig["onEvent"]>;
  readonly installationTeamId: string | undefined;
}): Promise<void> {
  const multiApp = input.multiApp === true;
  if (multiApp && (!input.appId || !input.installationTeamId)) {
    log.warn("dropped Slack event: multiApp mode requires api_app_id and installation team id", {
      eventType: input.envelope.event.type,
    });
    return;
  }
  const eventTeamId = input.envelope.event.team_id;
  const teamId =
    typeof eventTeamId === "string"
      ? eventTeamId
      : typeof input.envelope.team_id === "string"
        ? input.envelope.team_id
        : undefined;
  const background = createBackgroundWork({ adapterKind: "slack" });
  const waitUntil = background.waitUntilFor(input.envelope.event.type);
  const targetSendCounts = new Map<string, number>();
  const resolveEventToken = (target: SlackSessionTarget) => {
    const base = slackSessionToken(target);
    return multiApp && input.appId && input.installationTeamId
      ? ensureSlackMultiAppToken(base, {
          appId: input.appId,
          installationTeamId: input.installationTeamId,
        })
      : base;
  };
  const sourceFor = (target: SlackSessionTarget) => input.from(resolveEventToken(target));
  const ctx: SlackInboundEventContext = {
    cancel: ({ target, turnId }) => sourceFor(target).cancel({ turnId }),
    clear: ({ target }) => sourceFor(target).clear(),
    compact: ({ target }) => sourceFor(target).compact(),
    envelope: input.envelope,
    end: ({ reason, target }) => sourceFor(target).end({ reason }),
    resolveSession: ({ target }) => input.resolveSession(resolveEventToken(target)),
    respond: (answers, { auth, target }) =>
      sourceFor(target).respond(answers, {
        auth,
        state: withSlackResponder(
          undefined,
          typeof input.envelope.event.user === "string" ? input.envelope.event.user : undefined,
        ),
      }),
    send: async (message, options) => {
      const baseContext = {
        from: input.from,
        api: input.api,
        appId: input.appId,
        codeChannels: input.codeChannels,
        credentials: input.credentials,
        installationTeamId: input.installationTeamId,
        multiApp,
        teamId,
      };
      const sendOptions = toSessionSendOptions(options);
      let idempotencyKey = sendOptions.idempotencyKey;
      if (idempotencyKey === undefined && input.envelope.event_id) {
        const targetKey = `${options.target.channelId}:${options.target.threadTs ?? ""}`;
        const sendIndex = targetSendCounts.get(targetKey) ?? 0;
        targetSendCounts.set(targetKey, sendIndex + 1);
        idempotencyKey =
          sendIndex === 0 ? input.envelope.event_id : `${input.envelope.event_id}:${sendIndex}`;
      }
      return await receiveOnSlack(
        {
          ...sendOptions,
          ...(idempotencyKey !== undefined && { idempotencyKey }),
          target: options.target,
          message,
        },
        typeof input.envelope.event.user === "string"
          ? { ...baseContext, triggeringUserId: input.envelope.event.user }
          : baseContext,
      );
    },
    slack: buildSlackWorkspaceHandle({
      api: input.api,
      appId: input.appId,
      botToken: input.credentials?.botToken,
      installationTeamId: input.installationTeamId,
      teamId,
    }),
    waitUntil,
  };

  try {
    await input.handler(ctx, input.envelope.event);
  } catch (error) {
    logError(log, "event handler failed", error, {
      eventId: input.envelope.event_id,
      eventType: input.envelope.event.type,
    });
  } finally {
    await background.settle(Number.POSITIVE_INFINITY);
    background.close();
  }
}

export async function deliverSlackMessage(input: {
  readonly acknowledged: Promise<void> | undefined;
  readonly applyConversationKind: (kind: SlackConversationKind) => void;
  readonly botUserId: string | undefined;
  readonly conversationKind: Promise<SlackConversationKind>;
  readonly sessionOperations: SlackSessionOperations;
  readonly credentials: SlackChannelCredentials | undefined;
  readonly eventId?: string;
  readonly isMentioned: boolean;
  readonly startsThread: boolean;
  readonly kind: string;
  readonly message: Promise<SlackMessage>;
  readonly multiAppIdentity?: { readonly appId: string; readonly installationTeamId: string };
  readonly rawMessage: SlackMessage;
  readonly edit: SlackMessageEdit | undefined;
  readonly resolvesTypedInput: boolean;
  readonly result: Exclude<SlackInboundResult, null>;
  readonly setPendingThreadContext?: (entries: readonly SlackPendingThreadContextMessage[]) => void;
  readonly thread: SlackThread;
  readonly threadContext: LoadThreadContextMessagesOptions | undefined;
  readonly uploadPolicy: UploadPolicy;
  readonly users:
    | {
        readonly appId?: string;
        readonly resolver: SlackUserResolver;
        readonly request: SlackRequest;
        readonly teamId: string | undefined;
      }
    | undefined;
}): Promise<void> {
  const { edit, rawMessage, thread } = input;
  try {
    const loadsThreadContext = input.threadContext !== undefined && edit === undefined;
    const priorMessagesPromise = loadsThreadContext
      ? loadThreadContextMessages(thread, rawMessage, input.threadContext)
      : Promise.resolve([]);
    const existingSessionPromise =
      loadsThreadContext &&
      input.result.history === undefined &&
      rawMessage.threadTs !== rawMessage.ts
        ? input.sessionOperations.resolveSession()
        : undefined;
    const filePartsPromise =
      edit !== undefined
        ? Promise.resolve([])
        : collectInboundFileParts({
            botUserId: input.botUserId,
            fetchFileInfo: (fileId) => fetchSlackFileInfo(thread, fileId),
            fetchThreadWindow: (latest, size) => fetchSlackThreadWindow(thread, latest, size),
            isMentioned: input.kind === "app_mention",
            mention: rawMessage,
            thread,
            policy: input.uploadPolicy,
          });
    const usersPromise =
      input.users === undefined
        ? Promise.resolve(undefined)
        : priorMessagesPromise.then((priorMessages) =>
            resolveSlackUsers(input.users!.resolver, {
              ...(input.users!.appId !== undefined && { appId: input.users!.appId }),
              request: input.users!.request,
              teamId: input.users!.teamId,
              userIds: priorMessages.flatMap((prior) => (prior.user ? [prior.user] : [])),
            }),
          );

    const [conversationKind, message, priorMessages, existingSession, users, fileParts] =
      await Promise.all([
        input.conversationKind,
        input.message,
        priorMessagesPromise,
        existingSessionPromise,
        usersPromise,
        filePartsPromise,
      ]);
    await input.acknowledged;

    input.applyConversationKind(conversationKind);
    const startsSession =
      input.startsThread || (existingSessionPromise !== undefined && existingSession === undefined);
    const seedsHistory =
      priorMessages.length > 0 && input.result.history === undefined && startsSession;
    const deferThreadContext =
      !seedsHistory &&
      priorMessages.length > 0 &&
      input.threadContext?.since === "last-agent-reply" &&
      input.setPendingThreadContext !== undefined;
    if (deferThreadContext) {
      input.setPendingThreadContext!(
        priorMessages.map((prior) => ({
          text: formatSlackThreadMessage(prior, users),
          ts: prior.ts,
        })),
      );
    }
    const shared = {
      botUserId: input.botUserId,
      guidance: input.result.guidance,
      isMentioned: input.isMentioned,
      message,
    };
    const modelTurn = slackModelTurn(
      edit === undefined
        ? {
            ...shared,
            history: input.result.history,
            thread: {
              messages: deferThreadContext ? [] : priorMessages,
              startsSession,
              users,
            },
          }
        : { ...shared, edit },
    );
    const { history } = modelTurn;
    const turnMessage = buildSlackTurnMessage(modelTurn.message, fileParts);

    const channelContext = input.result.context ?? [];
    const title = conversationKind.isPrivate
      ? PRIVATE_SLACK_RUN_TITLE
      : (input.result.title ?? message.markdown);
    const typedText =
      input.resolvesTypedInput && edit === undefined
        ? slackTypedText(message.text, input.botUserId)
        : "";
    const idempotencyKey = deliveryKey(
      input.kind,
      rawMessage,
      edit,
      input.eventId,
      input.multiAppIdentity,
    );
    const sendOptions: SlackSendOptions = {
      auth: input.result.auth,
      ...(idempotencyKey !== undefined && { idempotencyKey }),
      ...(input.result.turnPolicy !== undefined && { turnPolicy: input.result.turnPolicy }),
      ...(channelContext.length > 0 && { context: channelContext }),
      ...(edit === undefined && { title, ...(history !== undefined && { history }) }),
      ...(fileParts.length === 0 && { answerText: typedText }),
    };

    const options: SlackSendOptions & StartsNewAddressOption = startsSession
      ? { ...sendOptions, [startsNewAddress]: true }
      : sendOptions;
    await input.sessionOperations.send(turnMessage, options);
  } catch (error) {
    logError(log, `${input.kind} delivery failed`, error, { channelId: rawMessage.channelId });
  }
}

export function slackTypedText(text: string, botUserId: string | undefined): string {
  if (botUserId === undefined) return text;
  return text.replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "gu"), "").trim();
}

function deliveryKey(
  kind: string,
  message: SlackMessage,
  edit: SlackMessageEdit | undefined,
  eventId: string | undefined,
  multiAppIdentity?: { readonly appId: string; readonly installationTeamId: string },
): string | undefined {
  if (kind === "app_mention" && edit === undefined) {
    return slackMentionKey(message, multiAppIdentity);
  }
  if (eventId === undefined || eventId.length === 0) return undefined;
  if (multiAppIdentity === undefined) return eventId;
  return `app:${encodeURIComponent(multiAppIdentity.appId)}:${encodeURIComponent(multiAppIdentity.installationTeamId)}:${eventId}`;
}

export function threadlessIdentityFromKey(idempotencyKey: string): string {
  return `key-${createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32)}`;
}

export async function receiveInNewCodeChannel(
  input: Parameters<typeof receiveOnSlack>[0],
  deps: Parameters<typeof receiveOnSlack>[1],
  target: {
    readonly appId?: string;
    readonly codeChannel: SlackCodeChannelTarget;
    readonly installationTeamId: string | undefined;
    readonly originChannelId: string;
  },
): Promise<SlackDelivery> {
  const { appId, codeChannel, installationTeamId, originChannelId } = target;
  const multiApp =
    deps.multiApp === true && appId && installationTeamId
      ? { appId, installationTeamId }
      : undefined;
  const { request } = buildSlackWorkspaceHandle({
    api: deps.api,
    ...(appId !== undefined && { appId }),
    botToken: deps.credentials?.botToken,
    installationTeamId,
    teamId: deps.teamId,
  });
  const opened = await openSlackCodeChannel({
    ...(appId !== undefined && { appId }),
    auth: input.auth,
    installationTeamId,
    ...(multiApp !== undefined && { multiApp }),
    name: codeChannel.name,
    originChannelId,
    originTs: codeChannel.originTs,
    request,
    teamId: deps.teamId,
    triggeringUserId: deps.triggeringUserId ?? slackUserIdFromAuthContext(input.auth),
  });
  const { message, target: _target, ...send } = input;
  const delivery = await deps
    .from(opened.address)
    .send(message, { ...send, auth: opened.auth, state: opened.state });
  return withSlackChannelId(delivery, opened.channelId);
}

export async function openSlackCodeChannel(input: {
  readonly appId?: string;
  readonly auth: SessionAuthContext | null;
  readonly installationTeamId: string | undefined;
  readonly multiApp?: SlackMultiAppIdentity;
  readonly name: string | undefined;
  readonly originChannelId: string;
  readonly originTs: string;
  readonly request: SlackRequest;
  readonly teamId: string | undefined;
  readonly triggeringUserId: string | undefined;
}): Promise<{
  readonly address: string;
  readonly auth: SessionAuthContext | null;
  readonly channelId: string;
  readonly state: SlackChannelState;
}> {
  const { channelId, isPrivate } = await createSlackCodeChannel({
    name: input.name ?? "",
    originChannelId: input.originChannelId,
    originTs: input.originTs,
    requester: input.auth?.principalId ?? "anonymous",
    request: input.request,
  });
  const baseAddress = slackCodeChannelContinuationToken(channelId);
  const address =
    input.multiApp === undefined
      ? baseAddress
      : ensureSlackMultiAppToken(baseAddress, input.multiApp);
  return {
    address,
    auth: codeChannelAuth(input.auth, channelId),
    channelId,
    state: {
      ...(input.appId !== undefined && { appId: input.appId }),
      audience: isPrivate ? "private" : "public",
      channelId,
      codeChannel: true,
      installationTeamId: input.installationTeamId ?? null,
      replyThreadTs: null,
      teamId: input.teamId ?? null,
      threadTs: null,
      triggeringUserId: input.triggeringUserId ?? null,
    },
  };
}

export function codeChannelAuth(
  auth: SessionAuthContext | null,
  codeChannelId: string,
): SessionAuthContext | null {
  if (auth?.authenticator !== "slack-webhook") return auth;
  const { thread_ts: _threadTs, ...attributes } = auth.attributes;
  return {
    ...auth,
    attributes: { ...attributes, channel_id: codeChannelId },
  };
}

export async function receiveOnSlack(
  input: GenericReceiveInput<SlackReceiveTarget>,
  deps: {
    readonly from: ChannelFrom<SlackChannelState>;
    readonly api: SlackTransportOptions | undefined;
    readonly appId?: string;
    readonly codeChannels: boolean;
    readonly credentials: SlackChannelCredentials | undefined;
    readonly installationTeamId?: string;
    readonly multiApp?: boolean;
    readonly teamId?: string;
    readonly triggeringUserId?: string;
  },
): Promise<SlackDelivery> {
  const { message, target, ...send } = input;
  const receiveTarget = target as Partial<SlackReceiveTarget>;
  const channelId = receiveTarget.channelId;
  if (!channelId || typeof channelId !== "string") {
    throw new Error("slackChannel().receive requires target.channelId.");
  }
  const requestedThreadTs =
    typeof receiveTarget.threadTs === "string" ? receiveTarget.threadTs : "";
  const appId = typeof receiveTarget.appId === "string" ? receiveTarget.appId : deps.appId;
  const installationTeamId =
    typeof receiveTarget.installationTeamId === "string"
      ? receiveTarget.installationTeamId
      : deps.installationTeamId;
  if (deps.multiApp === true && (!appId || !installationTeamId)) {
    throw new Error(
      "slackChannel({ multiApp: true }).receive requires target.appId and target.installationTeamId.",
    );
  }
  const initialMessage = receiveTarget.initialMessage;
  if (initialMessage && requestedThreadTs.length > 0) {
    throw new Error(
      "slackChannel().receive: `threadTs` and `initialMessage` are mutually exclusive.",
    );
  }
  if (receiveTarget.codeChannel !== undefined) {
    if (!deps.codeChannels) {
      throw new Error(
        "slackChannel().receive: set `codeChannels: true` on slackChannel() to open code channels.",
      );
    }
    if (initialMessage || requestedThreadTs.length > 0) {
      throw new Error(
        "slackChannel().receive: `codeChannel` can't be combined with `threadTs` or `initialMessage`.",
      );
    }
    return await receiveInNewCodeChannel(input, deps, {
      ...(appId !== undefined && { appId }),
      codeChannel: receiveTarget.codeChannel,
      installationTeamId,
      originChannelId: channelId,
    });
  }

  let threadTs = requestedThreadTs;
  if (initialMessage) {
    const { thread, slack } = buildSlackBinding({
      api: deps.api,
      appId,
      botToken: deps.credentials?.botToken,
      channelId,
      threadTs: "",
      installationTeamId,
      teamId: deps.teamId,
    });
    const { files, ...rootMessage } = initialMessage;
    const posted = await thread.post(rootMessage);
    threadTs = posted.id;
    if (files?.length) {
      try {
        await slack.uploadFiles(files);
      } catch (error) {
        log.warn("file upload after initial message post failed", { error });
      }
    }
  }

  const continuationThreadTs =
    threadTs ||
    (send.idempotencyKey === undefined
      ? crypto.randomUUID()
      : threadlessIdentityFromKey(send.idempotencyKey));
  const audience =
    receiveTarget.audience === undefined
      ? undefined
      : normalizeChannelAudience(receiveTarget.audience);
  const state: {
    appId: string | null;
    channelId: string;
    installationTeamId: string | null;
    threadTs: string | null;
    teamId: string | null;
    triggeringUserId: string | null;
    audience?: ChannelAudience;
  } = {
    appId: appId ?? null,
    channelId,
    installationTeamId: installationTeamId ?? null,
    threadTs: threadTs || null,
    teamId: deps.teamId ?? null,
    triggeringUserId: deps.triggeringUserId ?? null,
  };
  if (audience !== undefined) {
    state.audience = audience;
  }

  const token = deriveSlackContinuationToken({
    channelId,
    ...(deps.multiApp === true &&
      appId &&
      installationTeamId && { multiApp: { appId, installationTeamId } }),
    threadTs: continuationThreadTs,
  });
  const delivery = await deps.from(token).send(message, { ...send, state });
  return withSlackChannelId(delivery, channelId);
}

function withSlackChannelId(delivery: Delivery, channelId: string): SlackDelivery {
  return Object.assign(delivery, { channelId });
}
