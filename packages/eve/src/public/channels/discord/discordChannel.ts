import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import type { Interaction, RequestSettlement } from "#channel/interaction-prompts.js";
import { resolvedPromptLabel, responderName } from "#channel/resolved-prompt.js";
import { postedIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { readLimitedBytes } from "#internal/attachments/limited-read.js";
import { createLogger, logError } from "#internal/logging.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import { type AuthFn, localDev, routeAuth } from "#public/channels/auth.js";
import type { DiscordInstrumentationMetadata } from "#public/channels/discord/index.js";
import * as D from "#public/channels/discord/protocol.js";
import type {
  DiscordApiOptions,
  DiscordApiResponse,
  DiscordAttachment,
  DiscordChannelCredentials,
  DiscordCommandInteraction,
  DiscordComponentInteraction,
  DiscordInteraction,
  DiscordInteractionBase,
  DiscordMessageBody,
  DiscordModalSubmitInteraction,
  DiscordPostedMessage,
  DiscordUser,
} from "#public/channels/discord/protocol.js";
import { sameEnvironmentVercelOidc } from "#public/channels/same-environment-oidc.js";
import {
  asArray,
  asNonEmptyString,
  asNumber,
  asRecord,
  asString,
} from "#public/channels/shared/json.js";
import {
  buildSessionAuth,
  recordPrincipalName,
  type StandardChannelEvents,
  type StandardEventType,
} from "#public/channels/shared/platform.js";
import { parseJsonBodyOrNull, verifyOrUnauthorized } from "#public/channels/shared/webhook.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { ConversationSpace } from "#shared/conversation-context.js";
import { readNonEmptyString } from "#shared/guards.js";
import type { ValidatedAnswer } from "#shared/input.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { DiscordChannelCredentials } from "#public/channels/discord/protocol.js";

const log = createLogger("discord.channel");
const gatewayLog = createLogger("discord.gateway");
const CONVERSATIONAL_MESSAGE_TYPES = new Set([0, 19]);
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);
const WHOLE_CHANNEL = "channel";

/** Pre-dispatch Discord context passed to inbound command hooks. */
export interface DiscordContext {
  readonly discord: DiscordHandle;
}

/** Context passed to `discordChannel({ onAnswers })`. */
export interface DiscordAnswerContext extends DiscordContext {
  readonly defaultAuth: SessionAuthContext;
}

/** Channel-owned Discord context returned by `context()`. */
export type DiscordChannelContext = DiscordContext & { state: DiscordChannelState };

/** Event-handler Discord context, including continuation routing. */
export interface DiscordEventContext extends DiscordChannelContext, ChannelContinuationOps {}

/** JSON-serializable Discord channel state. */
export interface DiscordChannelState {
  audience?: ChannelAudience;
  channelId: string | null;
  conversationId: string | null;
  guildId: string | null;
  channelType?: number;
  applicationId: string | null;
  /** @internal */
  interactionToken?: string | null;
  /** @internal */
  initialResponseSent?: boolean;
  /** @internal */
  hasMessageAnchor?: boolean;
  /** @internal */
  hitlPrompts?: Record<string, DiscordHitlPrompt>;
  /** @internal */
  pendingSignIns?: Record<string, string>;
  /** @internal */
  triggeringUserId?: string;
  /** @internal */
  usersByPrincipal?: Record<string, string>;
}

/** Posted prompt metadata used to edit the message once eve resolves it. */
export interface DiscordHitlPrompt {
  readonly content: string;
  readonly messageId: string;
  readonly options: readonly Pick<InteractionOption, "id" | "label">[];
}

/** Target accepted by `receive(discord, { target })` for proactive sessions. */
export interface DiscordReceiveTarget {
  readonly channelId: string;
  readonly conversationId?: string;
  readonly initialMessage?: string | DiscordMessageBody;
}

/** Result of an inbound Discord command hook. Return `null` to ignore. */
export type DiscordCommandResult = {
  readonly auth: SessionAuthContext | null;
  readonly ephemeral?: boolean;
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly title?: string;
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Result of `onAnswers`: `{ auth }` to accept, or `null` to drop. */
export type DiscordAnswerResult = { readonly auth: SessionAuthContext | null } | null;

/** A Discord interaction that answers a pending request. */
export type DiscordAnswerInteraction = DiscordComponentInteraction | DiscordModalSubmitInteraction;

/** Per-event handlers for `discordChannel({ events })`. */
export type DiscordChannelEvents = StandardChannelEvents<
  DiscordEventContext,
  Exclude<StandardEventType, "response.admitted">
>;

/** An ordinary Discord message forwarded from the Gateway. */
export interface DiscordGatewayMessage {
  readonly id: string;
  readonly channelId: string;
  readonly guildId?: string;
  readonly content: string;
  readonly author: DiscordUser;
  readonly attachments: readonly DiscordAttachment[];
  readonly referencedMessageId?: string;
  readonly addressed: boolean;
  readonly raw: Record<string, unknown>;
}

/** Minutes of inactivity before Discord archives a thread. */
export type DiscordThreadAutoArchiveMinutes = 60 | 1440 | 4320 | 10080;

/** Options for starting a thread from a message. */
export interface DiscordStartThreadOptions {
  readonly name?: string;
  readonly autoArchiveMinutes?: DiscordThreadAutoArchiveMinutes;
}

/** Result of the Gateway message hook. Return `null` to ignore. */
export type DiscordMessageResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly title?: string;
  readonly conversation?: string;
  readonly startThread?: boolean | DiscordStartThreadOptions;
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Sync or async {@link DiscordMessageResult}. */
export type DiscordMessageResultOrPromise = DiscordMessageResult | Promise<DiscordMessageResult>;

/** Configuration for `discordChannel({ gateway })`. */
export interface DiscordGatewayConfig {
  readonly route?: string;
  readonly auth?: AuthFn<Request> | readonly AuthFn<Request>[];
  onMessage?(ctx: DiscordContext, message: DiscordGatewayMessage): DiscordMessageResultOrPromise;
  readonly startThread?: boolean | DiscordStartThreadOptions;
}

/** Configuration for {@link discordChannel}. */
export interface DiscordChannelConfig {
  readonly api?: Omit<DiscordApiOptions, "credentials">;
  readonly credentials?: DiscordChannelCredentials;
  readonly route?: string;
  readonly turnPolicy?: TurnPolicy;
  onCommand?(
    ctx: DiscordContext,
    interaction: DiscordCommandInteraction,
  ): DiscordCommandResult | Promise<DiscordCommandResult>;
  onAnswers?(
    ctx: DiscordAnswerContext,
    interaction: DiscordAnswerInteraction,
  ): DiscordAnswerResult | Promise<DiscordAnswerResult>;
  readonly gateway?: DiscordGatewayConfig;
  readonly events?: DiscordChannelEvents;
}

/** Low-level Discord handle exposed to hooks and event handlers. */
export interface DiscordHandle {
  readonly applicationId: string | undefined;
  readonly channelId: string;
  readonly conversationId: string;
  readonly guildId: string | undefined;
  readonly interactionToken: string | undefined;
  request(
    path: string,
    body: JsonObject,
    options?: DiscordRequestOptions,
  ): Promise<DiscordApiResponse>;
  post(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  sendChannelMessage(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  editOriginalResponse(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  followup(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  startTyping(): Promise<void>;
}

/** Options for {@link DiscordHandle.request}. */
export interface DiscordRequestOptions {
  readonly botAuth?: boolean;
  readonly method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
}

/** Concrete return type of {@link discordChannel}. */
export interface DiscordChannel extends Channel<
  DiscordChannelState,
  DiscordReceiveTarget,
  DiscordInstrumentationMetadata
> {}

/** Default {@link SessionAuthContext} for a Discord interaction user. */
export const defaultDiscordAuth = (i: DiscordInteractionBase): SessionAuthContext =>
  discordUserAuth(i.user, i.guildId, {
    channel_id: i.channelId,
    interaction_id: i.id,
    member_nick: i.member?.nick,
  });

/** Default {@link SessionAuthContext} for a Gateway message author. */
export const defaultDiscordMessageAuth = (m: DiscordGatewayMessage): SessionAuthContext =>
  discordUserAuth(m.author, m.guildId, { channel_id: m.channelId, message_id: m.id });

const discordUserAuth = (
  user: DiscordUser,
  guildId: string | undefined,
  attributes: Readonly<Record<string, string | undefined>>,
): SessionAuthContext =>
  buildSessionAuth({
    attributes: { ...attributes, user_id: user.id, username: user.username, guild_id: guildId },
    authenticator: "discord-interaction",
    issuer: guildId ? `discord:${guildId}` : "discord",
    principalId: guildId ? `discord:${guildId}:${user.id}` : `discord:${user.id}`,
    principalType: user.isBot ? "service" : "user",
  });

export const discordAudience = (t: number | undefined): ChannelAudience =>
  t === 1 || t === 3 || t === 12 ? "private" : "unknown";
export const signsInPrivately = (s: DiscordChannelState): boolean => s.channelType === 1;

export function discordConversationSpace(s: DiscordChannelState): ConversationSpace | undefined {
  if (!s.channelId) return undefined;
  if (s.guildId) {
    return {
      id: `discord:${s.guildId}:${s.channelId}`,
      type: "shared",
      ...(s.channelType === 12 && { visibility: "private" as const }),
      workspaceId: `discord:${s.guildId}`,
    };
  }
  if (s.channelType === 1)
    return { id: `discord:${s.channelId}`, type: "direct", visibility: "private" };
  return s.channelType === 3
    ? { id: `discord:${s.channelId}`, type: "shared", visibility: "private" }
    : undefined;
}

async function editDiscordMessage(
  discord: Pick<DiscordHandle, "channelId" | "request">,
  messageId: string,
  content: string,
): Promise<void> {
  const res = await discord.request(
    `/channels/${encodeURIComponent(discord.channelId)}/messages/${encodeURIComponent(messageId)}`,
    { allowed_mentions: D.DISCORD_NO_MENTIONS, components: [], content },
    { botAuth: true, method: "PATCH" },
  );
  if (!res.ok) throw new Error(`Discord message edit failed with HTTP ${res.status}.`);
}

const editResolvedPrompt = (
  discord: Pick<DiscordHandle, "channelId" | "request">,
  prompt: Pick<DiscordHitlPrompt, "content" | "messageId">,
  label: string,
) =>
  editDiscordMessage(
    discord,
    prompt.messageId,
    `${prompt.content}\n\n${label}`.slice(0, D.DISCORD_MESSAGE_CONTENT_MAX_LENGTH),
  );

const defaultEvents: DiscordChannelEvents = surfaceEvents<DiscordEventContext>({
  typing: (ch) => ch.discord.startTyping(),
  post: (ch, text) => ch.discord.post(text),
  restart: "command",
  requests: {
    async show(ch, request: Interaction) {
      const content =
        D.splitDiscordMessageContent(request.request.prompt)[0] ?? request.request.prompt;
      const components = D.renderInteractionComponents(request);
      const posted = await ch.discord.post({ components, content });
      if (!components.length || !posted.id) return;
      ch.state.hitlPrompts = {
        ...ch.state.hitlPrompts,
        [request.interactionId]: {
          content,
          messageId: posted.id,
          options: (request.request.options ?? []).map(({ id, label }) => ({ id, label })),
        },
      };
    },
    async settle(ch, settlement: RequestSettlement) {
      const { [settlement.interactionId]: prompt, ...rest } = ch.state.hitlPrompts ?? {};
      if (!prompt) return;
      ch.state.hitlPrompts = rest;
      const userId = responderName(ch.state.usersByPrincipal, settlement);
      const label = resolvedPromptLabel(
        settlement,
        prompt.options,
        userId ? `<@${userId}>` : undefined,
      );
      await editResolvedPrompt(ch.discord, prompt, label).catch((error) =>
        log.warn("Discord answered prompt edit failed", {
          error,
          requestId: settlement.interactionId,
        }),
      );
    },
  },
  signIns(ch): SignInSurface {
    const { discord } = ch;
    return {
      private: signsInPrivately(ch.state),
      postChallenge: async (s) =>
        (await discord.post(D.renderDiscordAuthorizationPrompt(s))).id || undefined,
      post: async (content) => (await discord.post({ content })).id || undefined,
      postStatus: async (s) =>
        (await discord.post(D.renderDiscordAuthorizationStatus(s))).id || undefined,
      edit: (id, content) =>
        editDiscordMessage(discord, id, content).catch((error) =>
          log.warn("Discord sign-in status edit failed", { error }),
        ),
      typing: () => discord.startTyping(),
      posted: postedIn(ch.state, "pendingSignIns"),
    };
  },
});

/** Discord channel factory for HTTP Interactions, proactive messages, and Gateway messages. */
export function discordChannel(config: DiscordChannelConfig = {}): DiscordChannel {
  const onCommand = config.onCommand ?? ((_ctx, i) => ({ auth: defaultDiscordAuth(i) }));
  const onAnswers =
    config.onAnswers ??
    (config.onCommand === undefined
      ? (ctx) => ({ auth: ctx.defaultAuth })
      : () => {
          log.warn(
            "dropped a Discord input response: onCommand is customized but onAnswers is not; set onAnswers to accept button presses and modal submissions",
          );
          return null;
        });

  return defineChannel<
    DiscordChannelState,
    DiscordChannelContext,
    DiscordReceiveTarget,
    DiscordInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    state: initialDiscordState(),
    metadata: (s) => ({ channelId: s.channelId, guildId: s.guildId }),
    audience: ({ state }) => state.audience ?? "unknown",
    space: ({ state }) => discordConversationSpace(state),
    fetchFile: D.createDiscordFetchFile(config.api?.fetch),
    context: (state, session) => ({ discord: buildDiscordHandle(config, state, session), state }),

    deliver(payload, ch) {
      const caller = payload.auth !== undefined ? payload.auth : ch.session.auth.current;
      const userId = payload.state?.triggeringUserId;
      if (
        caller &&
        typeof userId === "string" &&
        ch.state.usersByPrincipal?.[caller.principalId] !== userId
      ) {
        ch.state.usersByPrincipal = recordPrincipalName(
          ch.state.usersByPrincipal,
          caller.principalId,
          userId,
        );
      }
    },

    routes: [
      POST<DiscordChannelState>(
        config.route ?? "/eve/v1/discord",
        async (req, { from, resolveSession, waitUntil }) => {
          const body = await verifyOrUnauthorized(
            () =>
              D.verifyDiscordRequest(req, {
                publicKey: config.credentials?.webhookVerifier
                  ? undefined
                  : config.credentials?.publicKey,
                webhookVerifier: config.credentials?.webhookVerifier,
              }),
            (error) => log.warn("discord inbound verification failed", { error }),
          );
          if (body instanceof Response) return body;
          const parsed = parseJsonBodyOrNull(body);
          let raw: JsonObject;
          try {
            if (parsed === null) throw new Error("invalid JSON");
            raw = parseJsonObject(parsed);
          } catch (error) {
            log.warn("inbound Discord body is not valid JSON", { error });
            return D.discordJson({ content: "invalid request", ephemeral: true });
          }
          if (raw.type === 1) return D.discordJson({ type: 1 });
          const interaction = D.parseDiscordInteraction(raw);
          if (!interaction)
            return D.discordJson({ content: "Unsupported Discord interaction.", ephemeral: true });

          const dispatchAnswers = async (
            ans: DiscordAnswerInteraction,
            conversationId: string,
            answers: readonly ValidatedAnswer[],
          ) => {
            const state = stateFromInteraction(
              ans,
              conversationId,
              conversationId !== ans.id,
              true,
            );
            const discord = buildDiscordHandle(config, state);
            let res: DiscordAnswerResult;
            try {
              res = await onAnswers({ defaultAuth: defaultDiscordAuth(ans), discord }, ans);
            } catch (error) {
              log.error("input response handler failed", { error });
              return;
            }
            if (res === null) return;
            const response = await respondOrRetireInactivePrompt(
              () =>
                from(
                  D.discordContinuationToken({ channelId: ans.channelId, conversationId }),
                ).respond(answers, { auth: res.auth, state: { triggeringUserId: ans.user.id } }),
              {
                async retirePrompt(label) {
                  const content = asNonEmptyString(asRecord(ans.raw.message)?.content);
                  if (ans.messageId && content)
                    await editResolvedPrompt(discord, { content, messageId: ans.messageId }, label);
                },
              },
              log,
            );
            if (response.outcome !== "inactive") return;
            await Promise.all([
              response.retirement,
              discord
                .followup({
                  content: INACTIVE_REQUEST_NOTICE,
                  flags: D.DISCORD_EPHEMERAL_MESSAGE_FLAG,
                })
                .catch((error) => log.error("inactive prompt notice failed", { error })),
            ]);
          };

          if (interaction.type === 2) {
            const state = stateFromInteraction(interaction, interaction.id, false, false);
            let res: DiscordCommandResult;
            try {
              res = await onCommand({ discord: buildDiscordHandle(config, state) }, interaction);
            } catch (error) {
              log.error("command handler failed", { error });
              return D.discordJson({
                content: "The Discord command handler failed.",
                ephemeral: true,
              });
            }
            if (!res) return D.discordJson({ content: "Command ignored.", ephemeral: true });
            waitUntil(
              from(
                D.discordContinuationToken({
                  channelId: interaction.channelId,
                  conversationId: interaction.id,
                }),
              )
                .send(
                  D.discordCommandContent(
                    D.commandInteractionMessage(interaction),
                    interaction.attachments,
                  ),
                  {
                    auth: res.auth,
                    context: [
                      D.formatDiscordContextBlock({
                        applicationId: interaction.applicationId,
                        channelId: interaction.channelId,
                        commandName: interaction.commandName,
                        guildId: interaction.guildId,
                        interactionId: interaction.id,
                        userId: interaction.user.id,
                        username: interaction.user.username,
                      }),
                      ...(res.context ?? []),
                    ],
                    history: res.history,
                    state: { ...state, triggeringUserId: interaction.user.id },
                    title: res.title,
                    ...(res.turnPolicy !== undefined && { turnPolicy: res.turnPolicy }),
                  },
                )
                .catch((error) => log.error("command delivery failed", { error })),
            );
            return D.discordDeferredJson(res.ephemeral === true);
          }

          if (interaction.type === 3) {
            const reveal = D.readDiscordAuthorizationReveal(interaction.customId);
            if (reveal !== null) {
              waitUntil(
                (async () => {
                  const discord = buildDiscordHandle(
                    config,
                    stateFromInteraction(interaction, interaction.messageId, true, false),
                  );
                  let auth: SessionAuthContext | null = null;
                  try {
                    auth =
                      (
                        await onAnswers(
                          { defaultAuth: defaultDiscordAuth(interaction), discord },
                          interaction,
                        )
                      )?.auth ?? null;
                  } catch (error) {
                    log.error("Discord sign-in press authorization failed", { error });
                  }
                  const reply = await D.answerDiscordAuthorizationReveal({
                    auth,
                    resolveSession: () =>
                      resolveSession(
                        D.discordContinuationToken({
                          channelId: interaction.channelId,
                          conversationId: interaction.messageId,
                        }),
                      ),
                    reveal,
                  });
                  await discord
                    .editOriginalResponse(reply)
                    .catch((error) => log.error("Discord sign-in reply failed", { error }));
                })(),
              );
              return D.discordDeferredJson(true);
            }
            if (D.isDiscordFreeformComponent(interaction.customId)) {
              return D.discordJsonBody(
                D.buildFreeformModalResponse({
                  customId: interaction.customId,
                  prompt: asNonEmptyString(asRecord(interaction.raw.message)?.content),
                }),
              );
            }
            const answers = D.deriveComponentAnswers(interaction);
            if (answers.length)
              waitUntil(dispatchAnswers(interaction, interaction.messageId, answers));
            return D.discordJsonBody({ type: 6 });
          }

          const answers = D.deriveModalAnswers(interaction);
          if (answers.length)
            waitUntil(
              dispatchAnswers(interaction, interaction.messageId ?? interaction.id, answers),
            );
          return D.discordJson({ content: "Answer received.", ephemeral: true });
        },
      ),
      ...(config.gateway ? [createGatewayRoute(config, config.gateway)] : []),
    ],

    async receive({ message, target, ...send }, { from }) {
      const t = target as Partial<DiscordReceiveTarget>;
      const channelId = readNonEmptyString(t.channelId);
      if (!channelId) throw new Error("discordChannel().receive requires target.channelId.");
      const requested = readNonEmptyString(t.conversationId);
      if (t.initialMessage !== undefined && requested !== undefined) {
        throw new Error(
          "discordChannel().receive: `conversationId` and `initialMessage` are mutually exclusive.",
        );
      }
      let conversationId = requested ?? "";
      let hasMessageAnchor = requested !== undefined;
      if (t.initialMessage !== undefined) {
        const posted = await buildDiscordHandle(config, {
          ...initialDiscordState(),
          channelId,
        }).sendChannelMessage(t.initialMessage);
        conversationId = posted.id;
        hasMessageAnchor = posted.id.length > 0;
      }
      return from(D.discordContinuationToken({ channelId, conversationId })).send(message, {
        ...send,
        state: {
          applicationId: null,
          channelId,
          conversationId: conversationId || null,
          guildId: null,
          hasMessageAnchor,
          initialResponseSent: true,
          interactionToken: null,
        },
      });
    },

    events: { ...defaultEvents, ...config.events },
  });
}

function createGatewayRoute(config: DiscordChannelConfig, gateway: DiscordGatewayConfig) {
  const auth = gateway.auth ?? [localDev(), sameEnvironmentVercelOidc()];
  const onMessage =
    gateway.onMessage ??
    ((_ctx, m) => (m.addressed ? { auth: defaultDiscordMessageAuth(m) } : null));
  const ignored = (reason: string) => Response.json({ accepted: false, reason });

  return POST<DiscordChannelState>(
    gateway.route ?? "/eve/v1/discord/gateway",
    async (req, { from, resolveSession }) => {
      const caller = await routeAuth(req, auth);
      if (caller instanceof Response) return caller;
      let body: Buffer;
      try {
        body = await readLimitedBytes(req, 1024 * 1024, "discord");
      } catch (error) {
        if (!(error instanceof EveAttachmentError)) throw error;
        return Response.json({ error: "Body exceeds 1 MB." }, { status: 413 });
      }
      const dispatch = asRecord(parseJsonBodyOrNull(body.toString("utf8")));
      if (!dispatch) return Response.json({ error: "Body is not JSON." }, { status: 400 });
      if (dispatch.t !== "MESSAGE_CREATE") return ignored("unsupported_event");

      const raw = asRecord(dispatch.d);
      const id = asNonEmptyString(raw?.id);
      const channelId = asNonEmptyString(raw?.channel_id);
      const msgType = asNumber(raw?.type);
      const author = raw ? D.parseDiscordUser(raw.author) : null;
      if (
        !raw ||
        !id ||
        !channelId ||
        !author ||
        (msgType !== undefined && !CONVERSATIONAL_MESSAGE_TYPES.has(msgType))
      )
        return ignored("invalid_message");
      if (author.isBot) return ignored("bot_author");

      const applicationId = await D.resolveDiscordApplicationId(config.credentials?.applicationId);
      const content = (asString(raw.content) ?? "")
        .replaceAll(`<@${applicationId}>`, "")
        .replaceAll(`<@!${applicationId}>`, "")
        .trim();
      const attachments = (asArray(raw.attachments) ?? []).flatMap(
        (e) => D.parseDiscordAttachment(e) ?? [],
      );
      if (!content && !attachments.length) return ignored("empty_message");

      const guildId = asNonEmptyString(raw.guild_id);
      const isDm = guildId === undefined;
      const channelSession = isDm
        ? undefined
        : await resolveSession(
            D.discordContinuationToken({ channelId, conversationId: WHOLE_CHANNEL }),
          );
      const refRec = asRecord(raw.message_reference);
      const referencedMessageId =
        refRec && (refRec.type === undefined || refRec.type === 0)
          ? asNonEmptyString(refRec.message_id)
          : undefined;
      const message: DiscordGatewayMessage = {
        addressed:
          isDm ||
          channelSession !== undefined ||
          (asArray(raw.mentions) ?? []).some((u) => asRecord(u)?.id === applicationId) ||
          asRecord(asRecord(raw.referenced_message)?.author)?.id === applicationId,
        attachments,
        author,
        channelId,
        content,
        guildId,
        id,
        raw,
        referencedMessageId,
      };
      const state: DiscordChannelState = {
        applicationId,
        channelId,
        conversationId: null,
        guildId: guildId ?? null,
        hasMessageAnchor: true,
        initialResponseSent: true,
        interactionToken: null,
        triggeringUserId: author.id,
        ...(isDm && { audience: discordAudience(1), channelType: 1 }),
      };

      let res: DiscordMessageResult;
      try {
        res = await onMessage({ discord: buildDiscordHandle(config, state) }, message);
      } catch (error) {
        logError(gatewayLog, "Discord message handler failed", error, { messageId: id });
        return Response.json({ error: "The message handler failed." }, { status: 500 });
      }
      if (res === null) return ignored("not_accepted");

      const explicit = asNonEmptyString(res.conversation);
      const startThread = res.startThread ?? gateway.startThread ?? true;
      state.conversationId = await (async () => {
        if (isDm || channelSession !== undefined) return explicit ?? WHOLE_CHANNEL;
        if (explicit === undefined && referencedMessageId !== undefined) {
          if (
            (await resolveSession(
              D.discordContinuationToken({ channelId, conversationId: referencedMessageId }),
            )) !== undefined
          )
            return referencedMessageId;
        } else if (explicit !== undefined && startThread === false) return explicit;
        const chType = await lookUpChannelType(config, channelId);
        if (chType !== undefined) state.audience = discordAudience(chType);
        if (chType !== undefined && THREAD_CHANNEL_TYPES.has(chType))
          return explicit ?? WHOLE_CHANNEL;
        if (startThread !== false) {
          const threadId = await startThreadFrom(
            config,
            message,
            startThread === true ? {} : startThread,
          );
          if (threadId) {
            state.channelId = threadId;
            state.audience = "unknown";
            return explicit ?? WHOLE_CHANNEL;
          }
        }
        return explicit ?? id;
      })();

      const session = await from(
        D.discordContinuationToken({
          channelId: state.channelId ?? channelId,
          conversationId: state.conversationId,
        }),
      ).send(D.discordCommandContent(content, attachments), {
        auth: res.auth,
        context: [
          D.formatDiscordContextBlock({
            applicationId,
            channelId,
            guildId,
            messageId: id,
            userId: author.id,
            username: author.username,
          }),
          ...(res.context ?? []),
        ],
        state,
        title: res.title,
        ...(res.turnPolicy !== undefined && { turnPolicy: res.turnPolicy }),
      });
      return Response.json({ accepted: true, sessionId: session.sessionId }, { status: 202 });
    },
  );
}

async function startThreadFrom(
  config: DiscordChannelConfig,
  message: DiscordGatewayMessage,
  options: DiscordStartThreadOptions,
): Promise<string | undefined> {
  const name =
    options.name?.trim() ||
    message.content.split("\n", 1)[0]?.trim() ||
    message.attachments[0]?.filename ||
    "Conversation";
  try {
    const api = {
      apiBaseUrl: config.api?.apiBaseUrl,
      botToken: await D.resolveDiscordBotToken(config.credentials?.botToken),
      fetch: config.api?.fetch,
    };
    const created = await D.callDiscordApi({
      ...api,
      body: {
        name: name.slice(0, 100),
        ...(options.autoArchiveMinutes !== undefined && {
          auto_archive_duration: options.autoArchiveMinutes,
        }),
      },
      path: `/channels/${encodeURIComponent(message.channelId)}/messages/${encodeURIComponent(message.id)}/threads`,
    });
    const threadId = asNonEmptyString(asRecord(created.body)?.id);
    if (!created.ok || !threadId) {
      gatewayLog.warn("Discord thread creation failed; answering in the channel", {
        channelId: message.channelId,
        status: created.status,
      });
      return undefined;
    }
    const added = await D.callDiscordApi({
      ...api,
      method: "PUT",
      path: `/channels/${encodeURIComponent(threadId)}/thread-members/${encodeURIComponent(message.author.id)}`,
    });
    if (!added.ok)
      gatewayLog.warn("Adding the author to a Discord thread failed", {
        status: added.status,
        threadId,
      });
    return threadId;
  } catch (error) {
    gatewayLog.warn("Discord thread creation failed; answering in the channel", {
      channelId: message.channelId,
      error,
    });
    return undefined;
  }
}

async function lookUpChannelType(
  config: DiscordChannelConfig,
  channelId: string,
): Promise<number | undefined> {
  try {
    const res = await D.callDiscordApi({
      apiBaseUrl: config.api?.apiBaseUrl,
      botToken: await D.resolveDiscordBotToken(config.credentials?.botToken),
      fetch: config.api?.fetch,
      method: "GET",
      path: `/channels/${encodeURIComponent(channelId)}`,
    });
    const type = asNumber(asRecord(res.body)?.type);
    if (res.ok && type !== undefined) return type;
    gatewayLog.warn("Discord channel lookup failed; treating the channel as a non-thread", {
      channelId,
      status: res.status,
    });
  } catch (error) {
    gatewayLog.warn("Discord channel lookup failed; treating the channel as a non-thread", {
      channelId,
      error,
    });
  }
  return undefined;
}

function buildDiscordHandle(
  config: DiscordChannelConfig,
  state: DiscordChannelState,
  session?: ChannelContext,
): DiscordHandle {
  const api = config.api;
  const credentials: DiscordChannelCredentials = {
    applicationId: state.applicationId ?? config.credentials?.applicationId,
    botToken: config.credentials?.botToken ?? (() => D.resolveDiscordBotToken()),
    publicKey: config.credentials?.publicKey,
    webhookVerifier: config.credentials?.webhookVerifier,
  };
  const norm = (m: string | DiscordMessageBody): DiscordMessageBody =>
    typeof m === "string" ? { content: m } : m;
  const anchor = (posted: DiscordPostedMessage) => {
    if (!posted.id) return;
    if (!state.hasMessageAnchor) {
      state.conversationId = posted.id;
      state.hasMessageAnchor = true;
    }
    if (state.channelId)
      session?.continuation?.alias(
        D.discordContinuationToken({ channelId: state.channelId, conversationId: posted.id }),
      );
  };
  const sendChannelMessage = async (m: string | DiscordMessageBody) => {
    if (!state.channelId)
      throw new Error("discordChannel: missing channel id for outbound message.");
    const posted = await D.sendDiscordChannelMessage({
      ...api,
      body: norm(m),
      credentials,
      channelId: state.channelId,
    });
    anchor(posted);
    return posted;
  };
  const editOriginalResponse = async (m: string | DiscordMessageBody) => {
    if (!state.interactionToken)
      throw new Error("discordChannel: missing interaction token for original response edit.");
    const posted = await D.editDiscordOriginalResponse({
      ...api,
      body: norm(m),
      credentials,
      interactionToken: state.interactionToken,
    });
    state.initialResponseSent = true;
    anchor(posted);
    return posted;
  };
  const followup = async (m: string | DiscordMessageBody) => {
    if (!state.interactionToken)
      throw new Error("discordChannel: missing interaction token for followup message.");
    const posted = await D.createDiscordFollowupMessage({
      ...api,
      body: norm(m),
      credentials,
      interactionToken: state.interactionToken,
    });
    anchor(posted);
    return posted;
  };
  return {
    applicationId: state.applicationId ?? undefined,
    channelId: state.channelId ?? "",
    conversationId: state.conversationId ?? "",
    guildId: state.guildId ?? undefined,
    interactionToken: state.interactionToken ?? undefined,
    request: (path, body, options) =>
      D.callDiscordApi({
        apiBaseUrl: api?.apiBaseUrl,
        body,
        botToken: options?.botAuth === true ? credentials.botToken : undefined,
        fetch: api?.fetch,
        method: options?.method,
        path,
      }),
    async post(message) {
      const base = norm(message);
      const bodies =
        typeof base.content === "string"
          ? D.splitDiscordMessageContent(base.content).map((c, i) =>
              i === 0
                ? { ...base, content: c }
                : {
                    ...(base.allowed_mentions !== undefined && {
                      allowed_mentions: base.allowed_mentions,
                    }),
                    content: c,
                  },
            )
          : [base];
      let first: DiscordPostedMessage | undefined;
      for (const b of bodies) {
        let posted: DiscordPostedMessage;
        if (state.interactionToken && state.applicationId) {
          try {
            posted = await (!state.initialResponseSent ? editOriginalResponse(b) : followup(b));
          } catch (error) {
            log.warn("Discord interaction-token delivery failed, falling back to channel message", {
              error,
            });
            posted = await sendChannelMessage(b);
          }
        } else posted = await sendChannelMessage(b);
        first ??= posted;
      }
      return first ?? { id: "", raw: null };
    },
    editOriginalResponse,
    followup,
    sendChannelMessage,
    async startTyping() {
      if (!state.channelId) return;
      await D.triggerDiscordTypingIndicator({
        ...api,
        credentials,
        channelId: state.channelId,
      }).catch((error) =>
        logError(log, "Discord typing indicator failed — swallowed", error, {
          channelId: state.channelId,
        }),
      );
    },
  };
}

const stateFromInteraction = (
  i: DiscordInteraction,
  conversationId: string,
  hasMessageAnchor: boolean,
  initialResponseSent: boolean,
): DiscordChannelState => ({
  audience: discordAudience(i.channelType),
  applicationId: i.applicationId,
  ...(i.channelType !== undefined && { channelType: i.channelType }),
  channelId: i.channelId,
  conversationId,
  guildId: i.guildId ?? null,
  hasMessageAnchor,
  initialResponseSent,
  interactionToken: i.token,
});

const initialDiscordState = (): DiscordChannelState => ({
  applicationId: null,
  channelId: null,
  conversationId: null,
  guildId: null,
  hasMessageAnchor: false,
  initialResponseSent: false,
  interactionToken: null,
});
