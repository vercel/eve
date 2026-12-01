import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
  type PromptResponse,
} from "#channel/inactive-prompt.js";
import type { Interaction, RequestSettlement } from "#channel/interaction-prompts.js";
import { resolvedPromptAnswer } from "#channel/resolved-prompt.js";
import { postedIn, type SignIn, type SignInSurface } from "#channel/sign-in.js";
import { surfaceEvents } from "#channel/surface.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import { createLogger, logError } from "#internal/logging.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import { buildTurnMessageContent } from "#public/channels/shared/attachments.js";
import {
  buildSessionAuth,
  type StandardChannelEvents,
  type StandardEventType,
} from "#public/channels/shared/platform.js";
import { parseJsonBodyOrNull, verifyOrUnauthorized } from "#public/channels/shared/webhook.js";
import type { TeamsInstrumentationMetadata } from "#public/channels/teams/index.js";
import * as P from "#public/channels/teams/protocol.js";
import type {
  TeamsActivity,
  TeamsApiOptions,
  TeamsApiResponse,
  TeamsChannelAccount,
  TeamsChannelCredentials,
  TeamsFilesConfig,
  TeamsInvokeActivity,
  TeamsMention,
  TeamsMessageActivity,
  TeamsMessageBody,
  TeamsOutboundActivity,
  TeamsPostedActivity,
} from "#public/channels/teams/protocol.js";
import { verifyTeamsRequest } from "#public/channels/teams/verify.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelContinuationOps,
} from "#public/definitions/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type {
  ConversationSpace,
  ConversationSpaceType,
  ConversationSpaceVisibility,
} from "#shared/conversation-context.js";
import { readNonEmptyString } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";

export type { TeamsChannelCredentials } from "#public/channels/teams/protocol.js";

const log = createLogger("teams.channel");

/** Pre-dispatch Teams context passed to invoke hooks. */
export interface TeamsContext {
  readonly teams: TeamsHandle;
  readonly thread: TeamsThread;
}

/** Message-scoped context handed to `teamsChannel({ onMessage })`. */
export interface TeamsInboundMessageContext extends TeamsContext {
  isSubscribed(): Promise<boolean>;
}

/** Channel-owned Teams context returned by `context()`. */
export interface TeamsChannelContext extends TeamsContext {
  readonly adaptiveCardVersion: string;
  state: TeamsChannelState;
}

/** Event-handler Teams context, including continuation routing. */
export interface TeamsEventContext extends TeamsChannelContext, ChannelContinuationOps {}

/** A posted question or approval card, kept until eve resolves its request. */
export interface TeamsPendingPromptCard {
  readonly activityId: string;
  readonly options?: readonly Pick<InteractionOption, "id" | "label">[];
  readonly prompt: string;
}

/** JSON-serializable Teams channel state. */
export interface TeamsChannelState {
  bot: TeamsChannelAccount | null;
  channelId: string | null;
  conversationId: string | null;
  conversationType: string | null;
  replyToActivityId: string | null;
  serviceUrl: string | null;
  teamId: string | null;
  tenantId: string | null;
  triggeringUser: TeamsChannelAccount | null;
  /** @internal */
  pendingAuthActivityIds?: Record<string, string>;
  /** @internal */
  pendingPromptCards?: Record<string, TeamsPendingPromptCard>;
  approvalResponderAccounts?: Record<string, TeamsChannelAccount>;
}

/** Target accepted by `receive(teams, { target })` for proactive sessions. */
export interface TeamsReceiveTarget {
  readonly channelId?: string;
  readonly conversationId: string;
  readonly conversationType?: string;
  readonly initialMessage?: string | TeamsMessageBody;
  readonly replyToActivityId?: string;
  readonly serviceUrl: string;
  readonly teamId?: string;
  readonly tenantId?: string;
}

/** Result of an inbound Teams message hook. Return `null` to ignore. */
export type TeamsInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly history?: readonly SessionHistoryMessage[];
  readonly title?: string;
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Result of a Teams HITL submission authorization hook. Return `null` to reject. */
export type TeamsAnswerResult = { readonly auth: SessionAuthContext | null } | null;

/** Result of a non-HITL Teams invoke hook. */
export type TeamsInvokeResult = Record<string, unknown> | Response | null | undefined;

/** Event handlers supported by `teamsChannel({ events })`. */
export type TeamsChannelEvents = StandardChannelEvents<
  TeamsEventContext,
  Exclude<StandardEventType, "response.admitted">
>;

/** Configuration for {@link teamsChannel}. */
export interface TeamsChannelConfig {
  readonly adaptiveCardVersion?: string;
  readonly api?: Omit<TeamsApiOptions, "credentials">;
  readonly credentials?: TeamsChannelCredentials;
  readonly events?: TeamsChannelEvents;
  readonly files?: TeamsFilesConfig;
  readonly route?: string;
  readonly turnPolicy?: TurnPolicy;
  onMessage?(
    ctx: TeamsInboundMessageContext,
    message: TeamsMessageActivity,
  ): TeamsInboundResult | Promise<TeamsInboundResult>;
  onAnswers?(
    ctx: TeamsContext,
    activity: TeamsInvokeActivity | TeamsMessageActivity,
  ): TeamsAnswerResult | Promise<TeamsAnswerResult>;
  onInvoke?(
    ctx: TeamsContext,
    activity: TeamsInvokeActivity,
  ): TeamsInvokeResult | Promise<TeamsInvokeResult>;
}

/** Low-level Teams handle exposed to hooks and event handlers. */
export interface TeamsHandle {
  readonly channelId: string | undefined;
  readonly conversationId: string;
  readonly conversationType: string | undefined;
  readonly replyToActivityId: string | undefined;
  readonly serviceUrl: string;
  readonly teamId: string | undefined;
  readonly tenantId: string | undefined;
  request(
    path: string,
    body: TeamsOutboundActivity | JsonObject,
    options?: TeamsRequestOptions,
  ): Promise<TeamsApiResponse>;
  sendActivity(
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  replyToActivity(
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  updateActivity(
    activityId: string,
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  startTyping(): Promise<void>;
}

/** Conversation-scoped Teams operations. */
export interface TeamsThread {
  mentionUser(user: { readonly id: string; readonly name?: string }): TeamsMention;
  post(message: string | TeamsMessageBody): Promise<TeamsPostedActivity>;
  startTyping(): Promise<void>;
  update(activityId: string, message: string | TeamsMessageBody): Promise<TeamsPostedActivity>;
}

/** Options for {@link TeamsHandle.request}. */
export interface TeamsRequestOptions {
  readonly method?: "DELETE" | "GET" | "POST" | "PUT";
}

/** Concrete return type of {@link teamsChannel}. */
export interface TeamsChannel extends Channel<
  TeamsChannelState,
  TeamsReceiveTarget,
  TeamsInstrumentationMetadata
> {}

/** Default auth projection for Teams message actors. */
export function defaultTeamsAuth(
  m: TeamsMessageActivity | TeamsInvokeActivity,
): SessionAuthContext {
  return {
    ...buildSessionAuth({
      attributes: {
        activity_id: m.id,
        conversation_id: m.conversation.id,
        scope: m.scope,
        user_id: m.from.id,
        user_name: m.from.name,
        aad_object_id: m.from.aadObjectId,
        tenant_id: m.tenantId,
        team_id: m.teamId,
        channel_id: m.teamsChannelId,
      },
      authenticator: "teams-activity",
      issuer: m.tenantId ? `teams:${m.tenantId}` : "teams",
      principalId: m.tenantId ? `teams:${m.tenantId}:${m.from.id}` : `teams:${m.from.id}`,
      principalType: m.from.role === "bot" ? "service" : "user",
    }),
    subject: m.from.aadObjectId,
  };
}

export function teamsMentionUser(user: {
  readonly id: string;
  readonly name?: string;
}): TeamsMention {
  const label = (user.name ?? user.id)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return {
    mentioned: { id: user.id, name: user.name },
    text: `<at>${label}</at>`,
    type: "mention",
  };
}

export function teamsConversationSpace(
  s: Pick<TeamsChannelState, "channelId" | "conversationId" | "conversationType" | "tenantId">,
): ConversationSpace | undefined {
  if (!s.tenantId) return undefined;
  const ws = `teams:${s.tenantId}`;
  const mk = (
    id: string,
    type: ConversationSpaceType,
    visibility?: ConversationSpaceVisibility,
  ): ConversationSpace => ({
    id: `${ws}:${id}`,
    type,
    ...(visibility && { visibility }),
    workspaceId: ws,
  });
  if (s.conversationType === "channel") return s.channelId ? mk(s.channelId, "shared") : undefined;
  if (!s.conversationId) return undefined;
  if (s.conversationType === "personal") return mk(s.conversationId, "direct", "private");
  return s.conversationType === "groupChat" ? mk(s.conversationId, "shared", "private") : undefined;
}

const defaultEvents: TeamsChannelEvents = surfaceEvents<TeamsEventContext>({
  typing: (ch) => ch.thread.startTyping(),
  async post(ch, text) {
    for (const chunk of P.splitTeamsMessageText(text)) await ch.thread.post(chunk);
  },
  restart: "Teams conversation",
  requests: {
    async show(ch, request: Interaction) {
      const posted = await ch.thread.post(
        P.renderInteractionMessage(request, {
          adaptiveCardVersion: ch.adaptiveCardVersion,
          replyToActivityId: ch.teams.replyToActivityId,
        }),
      );
      if (!posted.id) return;
      const card = { activityId: posted.id, prompt: request.request.prompt };
      ch.state.pendingPromptCards = {
        ...ch.state.pendingPromptCards,
        [request.interactionId]:
          request.request.kind === "question"
            ? {
                ...card,
                options: (request.request.options ?? []).map(({ id, label }) => ({ id, label })),
              }
            : card,
      };
    },
    async settle(ch, s: RequestSettlement) {
      const { [s.interactionId]: card, ...rest } = ch.state.pendingPromptCards ?? {};
      if (!card) return;
      const decided = s.outcome === "accepted" || s.outcome === "declined";
      const account =
        decided && s.responder ? ch.state.approvalResponderAccounts?.[s.responder.id] : undefined;
      const actor = account?.name ?? account?.id;
      let label = resolvedPromptAnswer(s, card.options);
      let by: string | undefined;
      if (s.kind === "approval" && actor !== undefined) label = `${label} by ${actor}`;
      else by = actor;
      await ch.thread.update(
        card.activityId,
        P.renderAnsweredInteractionMessage({ by, includeText: false, label, prompt: card.prompt }),
      );
      ch.state.pendingPromptCards = rest;
    },
  },
  signIns(ch): SignInSurface {
    const opts = (signIn: SignIn) => {
      const responder = signIn.principalId
        ? ch.state.approvalResponderAccounts?.[signIn.principalId]
        : undefined;
      const user = responder ?? (signIn.responseId === undefined ? ch.state.triggeringUser : null);
      return {
        adaptiveCardVersion: ch.adaptiveCardVersion,
        replyToActivityId: ch.teams.replyToActivityId,
        requester: user ? (user.name ?? user.id) : undefined,
      };
    };
    return {
      private: ch.state.conversationType === "personal",
      postChallenge: async (s) =>
        (await ch.thread.post(P.renderTeamsAuthorizationPrompt(s, opts(s)))).id,
      post: async (text) => (await ch.thread.post({ text })).id,
      postStatus: async (s) =>
        (await ch.thread.post(P.renderTeamsAuthorizationStatus(s, opts(s)))).id,
      edit: async (id, text) => {
        await ch.thread.update(id, P.renderAnsweredInteractionMessage({ prompt: text }));
      },
      typing: () => ch.thread.startTyping(),
      posted: postedIn(ch.state, "pendingAuthActivityIds"),
    };
  },
});

/** Teams channel factory for Bot Framework Activities and proactive messages. */
export function teamsChannel(config: TeamsChannelConfig = {}): TeamsChannel {
  const filesPolicy = P.normalizeTeamsFilesPolicy(config.files);
  const onMessage =
    config.onMessage ??
    (async (ctx, m) => {
      if (m.from.role === "bot" || m.from.id === m.recipient.id) return null;
      if (m.scope !== "personal" && !m.isBotMentioned) return null;
      await ctx.thread.startTyping();
      return { auth: defaultTeamsAuth(m) };
    });
  const onAnswers =
    config.onAnswers ??
    (config.onMessage === undefined ? (_ctx, a) => ({ auth: defaultTeamsAuth(a) }) : () => null);
  const ok = () => new Response("ok", { status: 200 });

  return defineChannel<
    TeamsChannelState,
    TeamsChannelContext,
    TeamsReceiveTarget,
    TeamsInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    uploadPolicy: config.files?.uploadPolicy,
    state: initialTeamsState(),
    fetchFile: P.createTeamsFetchFile(filesPolicy, {
      ...config.api,
      credentials: config.credentials,
    }),
    metadata: (s) => ({
      channelId: s.channelId,
      conversationType: s.conversationType,
      teamId: s.teamId,
    }),
    audience: ({ state }): ChannelAudience =>
      state.conversationType === "personal" || state.conversationType === "groupChat"
        ? "private"
        : "unknown",
    space: ({ state }) => teamsConversationSpace(state),
    context: (state, session) => ({
      ...buildTeamsBinding(config, state, session),
      adaptiveCardVersion: config.adaptiveCardVersion ?? "1.5",
      state,
    }),

    deliver(payload, ch) {
      const s = payload.state;
      if (s?.pendingPromptCards)
        ch.state.pendingPromptCards = { ...s.pendingPromptCards, ...ch.state.pendingPromptCards };
      const caller = payload.auth !== undefined ? payload.auth : ch.session.auth.current;
      const sender = payload.message === undefined ? undefined : s?.triggeringUser;
      const responders =
        caller && sender
          ? { ...s?.approvalResponderAccounts, [caller.principalId]: sender }
          : s?.approvalResponderAccounts;
      if (responders)
        ch.state.approvalResponderAccounts = {
          ...ch.state.approvalResponderAccounts,
          ...responders,
        };
    },

    routes: [
      POST<TeamsChannelState>(
        config.route ?? "/eve/v1/teams",
        async (req, { from, resolveSession, waitUntil }) => {
          const verified = await verifyOrUnauthorized(
            () =>
              verifyTeamsRequest(req, {
                appId: config.credentials?.webhookVerifier ? undefined : config.credentials?.appId,
                webhookVerifier: config.credentials?.webhookVerifier,
              }),
            (error) => log.warn("teams inbound verification failed", { error }),
          );
          if (verified instanceof Response) return verified;
          const parsed = parseJsonBodyOrNull(verified.body);
          let raw: JsonObject;
          try {
            if (parsed === null) throw new Error("invalid JSON");
            raw = parseJsonObject(parsed);
          } catch (error) {
            log.warn("inbound Teams body is not valid JSON", { error });
            return ok();
          }
          if (verified.serviceUrl !== undefined && raw.serviceUrl !== verified.serviceUrl) {
            log.warn("Teams activity service URL does not match the verified token.");
            return new Response("unauthorized", { status: 401 });
          }
          const activity = P.parseTeamsActivity(raw);
          if (!activity) return ok();

          const dispatchAnswers = async (
            act: TeamsInvokeActivity | TeamsMessageActivity,
          ): Promise<PromptResponse | undefined> => {
            const answers = P.deriveTeamsAnswers(act as TeamsActivity);
            if (!answers.length) return undefined;
            const state = stateFromActivity(act);
            const ctx = buildTeamsBinding(config, state);
            let res: TeamsAnswerResult;
            try {
              res = await onAnswers(ctx, act);
            } catch (error) {
              log.error("Teams input response authorization failed", { error });
              return undefined;
            }
            if (res === null) return undefined;
            return respondOrRetireInactivePrompt(
              () =>
                from(cardToken(act, state, P.readTeamsInputReplyToActivityId(act))).respond(
                  answers,
                  { auth: res.auth, state: answerStatePatch(act, res.auth) },
                ),
              {
                async retirePrompt(label) {
                  if (act.replyToId)
                    await ctx.thread.update(
                      act.replyToId,
                      P.renderSettledCard(P.readTeamsInputPrompt(act), { text: label }),
                    );
                },
              },
              log,
            );
          };

          if (activity.type === "message") {
            waitUntil(
              P.deriveTeamsAnswers(activity).length > 0
                ? dispatchAnswers(activity).then((a) =>
                    a?.outcome === "inactive" ? a.retirement : undefined,
                  )
                : (async () => {
                    const state = stateFromActivity(activity);
                    const token = stateToken(state);
                    const ctx: TeamsInboundMessageContext = {
                      ...buildTeamsBinding(config, state),
                      isSubscribed: async () => (await resolveSession(token)) !== undefined,
                    };
                    let res: TeamsInboundResult;
                    try {
                      res = await onMessage(ctx, activity);
                    } catch (error) {
                      log.error("Teams message handler failed", { error });
                      return;
                    }
                    if (!res) return;
                    try {
                      await from(token).send(
                        buildTurnMessageContent(
                          activity.text,
                          P.collectTeamsFileParts(activity.attachments, filesPolicy),
                        ),
                        {
                          auth: res.auth,
                          context: [
                            P.formatTeamsContextBlock({
                              activityId: activity.id,
                              botId: activity.recipient.id,
                              channelId: activity.teamsChannelId,
                              conversationId: activity.conversation.id,
                              conversationType: activity.conversationType,
                              isMentioned: activity.isBotMentioned,
                              scope: activity.scope,
                              teamId: activity.teamId,
                              tenantId: activity.tenantId,
                              userId: activity.from.id,
                              userName: activity.from.name,
                            }),
                            ...(res.context ?? []),
                          ],
                          history: res.history,
                          state,
                          title: res.title,
                          ...(res.turnPolicy !== undefined && { turnPolicy: res.turnPolicy }),
                        },
                      );
                    } catch (error) {
                      log.error("Teams message delivery failed", { error });
                    }
                  })(),
            );
            return ok();
          }

          if (activity.type === "invoke") {
            const reveal = P.readTeamsAuthorizationReveal(activity);
            if (reveal !== null) {
              const state = stateFromActivity(activity);
              let auth: SessionAuthContext | null = null;
              try {
                auth = (await onAnswers(buildTeamsBinding(config, state), activity))?.auth ?? null;
              } catch (error) {
                log.error("Teams sign-in press authorization failed", { error });
              }
              const token = cardToken(activity, state, reveal.replyToActivityId ?? null);
              return Response.json(
                await P.answerTeamsAuthorizationReveal({
                  adaptiveCardVersion: config.adaptiveCardVersion ?? "1.5",
                  auth,
                  presser: activity.from,
                  resolveSession: () => resolveSession(token),
                  reveal,
                }),
              );
            }
            if (P.deriveTeamsAnswers(activity).length > 0) {
              const answer = await dispatchAnswers(activity);
              if (answer?.outcome !== "inactive") return Response.json(P.teamsInvokeResponse());
              waitUntil(answer.retirement);
              return Response.json(P.teamsInvokeResponse({ message: INACTIVE_REQUEST_NOTICE }));
            }
            if (!config.onInvoke) return ok();
            const result = await config.onInvoke(
              buildTeamsBinding(config, stateFromActivity(activity)),
              activity,
            );
            if (result instanceof Response) return result;
            return result && typeof result === "object" ? Response.json(result) : ok();
          }
          return ok();
        },
      ),
    ],

    async receive({ message, target, ...send }, { from }) {
      const t = target as Partial<TeamsReceiveTarget>;
      const serviceUrl = readNonEmptyString(t.serviceUrl);
      const conversationId = readNonEmptyString(t.conversationId);
      if (!serviceUrl || !conversationId) {
        throw new Error(
          "teamsChannel().receive requires target.serviceUrl and target.conversationId.",
        );
      }
      const conversationType = readNonEmptyString(t.conversationType) ?? null;
      let replyToActivityId = readNonEmptyString(t.replyToActivityId) ?? null;
      if (t.initialMessage !== undefined && replyToActivityId !== null) {
        throw new Error(
          "teamsChannel().receive: `replyToActivityId` and `initialMessage` are mutually exclusive.",
        );
      }
      const state: TeamsChannelState = {
        ...initialTeamsState(),
        channelId: readNonEmptyString(t.channelId) ?? null,
        conversationId,
        conversationType,
        replyToActivityId,
        serviceUrl,
        teamId: readNonEmptyString(t.teamId) ?? null,
        tenantId: readNonEmptyString(t.tenantId) ?? null,
      };
      if (t.initialMessage !== undefined) {
        const posted = await buildTeamsBinding(config, state).thread.post(t.initialMessage);
        if (conversationType !== "personal" && posted.id) {
          replyToActivityId = posted.id;
          state.replyToActivityId = posted.id;
        }
      }
      return from(
        P.teamsContinuationToken({ conversationId, replyToActivityId, tenantId: state.tenantId }),
      ).send(message, { ...send, state });
    },

    events: { ...defaultEvents, ...config.events },
  });
}

function buildTeamsBinding(
  config: TeamsChannelConfig,
  state: TeamsChannelState,
  session?: ChannelContext,
): TeamsContext {
  const conn = () => {
    if (!state.conversationId || !state.serviceUrl) {
      throw new Error("teamsChannel: missing serviceUrl or conversationId for outbound message.");
    }
    return {
      ...config.api,
      credentials: config.credentials,
      conversationId: state.conversationId,
      serviceUrl: state.serviceUrl,
    };
  };
  const teams: TeamsHandle = {
    channelId: state.channelId ?? undefined,
    conversationId: state.conversationId ?? "",
    conversationType: state.conversationType ?? undefined,
    replyToActivityId: state.replyToActivityId ?? undefined,
    serviceUrl: state.serviceUrl ?? "",
    teamId: state.teamId ?? undefined,
    tenantId: state.tenantId ?? undefined,
    request: (path, body, options) =>
      P.callTeamsConnectorApi({ ...conn(), body, method: options?.method, path }),
    async sendActivity(activity) {
      const base = conn();
      const body = buildOutboundActivity(state, activity);
      const posted =
        state.replyToActivityId !== null
          ? await P.replyToTeamsActivity({ ...base, body, activityId: state.replyToActivityId })
          : await P.sendTeamsActivity({ ...base, body });
      if (posted.id && !state.replyToActivityId && state.conversationType !== "personal") {
        state.replyToActivityId = posted.id;
        if (state.conversationId) {
          session?.continuation?.alias(
            P.teamsContinuationToken({
              conversationId: state.conversationId,
              replyToActivityId: posted.id,
              tenantId: state.tenantId,
            }),
          );
        }
      }
      return posted;
    },
    replyToActivity(activity) {
      if (!state.replyToActivityId) throw new Error("teamsChannel: missing reply activity id.");
      return P.replyToTeamsActivity({
        ...conn(),
        body: buildOutboundActivity(state, activity),
        activityId: state.replyToActivityId,
      });
    },
    updateActivity(activityId, activity) {
      const base = conn();
      return P.updateTeamsActivity({
        ...base,
        activityId,
        body: buildUpdateActivity(activity),
        conversationId: P.normalizeTeamsContinuationAddress({ conversationId: base.conversationId })
          .conversationId,
      });
    },
    startTyping: () => P.triggerTeamsTypingIndicator(conn()),
  };
  return {
    teams,
    thread: {
      mentionUser: teamsMentionUser,
      post: (m) => teams.sendActivity(m),
      startTyping: async () => {
        try {
          await teams.startTyping();
        } catch (error) {
          logError(log, "Teams typing indicator failed — swallowed", error);
        }
      },
      update: (id, m) => teams.updateActivity(id, m),
    },
  };
}

function stateFromActivity(a: TeamsMessageActivity | TeamsInvokeActivity): TeamsChannelState {
  const { replyToActivityId } = P.normalizeTeamsContinuationAddress({
    conversationId: a.conversation.id,
    replyToActivityId: P.teamsThreadRootActivityId(a),
  });
  return {
    bot: a.recipient,
    channelId: a.teamsChannelId ?? null,
    conversationId: a.conversation.id,
    conversationType: a.conversationType ?? a.scope,
    pendingAuthActivityIds: {},
    replyToActivityId,
    serviceUrl: a.serviceUrl,
    teamId: a.teamId ?? null,
    tenantId: a.tenantId ?? null,
    triggeringUser: a.from,
  };
}

const cardToken = (
  a: TeamsMessageActivity | TeamsInvokeActivity,
  s: TeamsChannelState,
  replyToActivityId: string | null,
) =>
  replyToActivityId === null
    ? stateToken(s)
    : P.teamsContinuationToken({
        conversationId: a.conversation.id,
        replyToActivityId,
        tenantId: a.tenantId,
      });

function answerStatePatch(
  a: TeamsInvokeActivity | TeamsMessageActivity,
  auth: SessionAuthContext | null,
): Partial<TeamsChannelState> | undefined {
  if (auth?.principalId === undefined) return undefined;
  const approvalResponderAccounts = { [auth.principalId]: a.from };
  const requestId = P.isTeamsToolApprovalResponseActivity(a)
    ? P.deriveTeamsAnswers(a)[0]?.interactionId
    : undefined;
  return requestId && a.replyToId
    ? {
        approvalResponderAccounts,
        pendingPromptCards: {
          [requestId]: {
            activityId: a.replyToId,
            prompt: P.readTeamsInputPrompt(a) ?? "Tool approval",
          },
        },
      }
    : { approvalResponderAccounts };
}

const initialTeamsState = (): TeamsChannelState => ({
  bot: null,
  channelId: null,
  conversationId: null,
  conversationType: null,
  approvalResponderAccounts: {},
  pendingPromptCards: {},
  pendingAuthActivityIds: {},
  replyToActivityId: null,
  serviceUrl: null,
  teamId: null,
  tenantId: null,
  triggeringUser: null,
});

function stateToken(s: TeamsChannelState): string {
  if (!s.conversationId) throw new Error("teamsChannel: missing conversation id.");
  return P.teamsContinuationToken({
    conversationId: s.conversationId,
    replyToActivityId: s.replyToActivityId,
    tenantId: s.tenantId,
  });
}

function buildOutboundActivity(
  s: TeamsChannelState,
  msg: TeamsMessageBody | TeamsOutboundActivity | string,
): TeamsOutboundActivity {
  if (typeof msg !== "string" && "type" in msg && msg.type === "typing") return msg;
  const body = P.normalizeTeamsPostInput(msg);
  const merged: Record<string, unknown> = { ...body.channelData };
  if (s.tenantId) merged.tenant = { id: s.tenantId };
  if (s.teamId) merged.team = { id: s.teamId };
  if (s.channelId) merged.channel = { id: s.channelId };
  return {
    ...body,
    channelData: Object.keys(merged).length > 0 ? parseJsonObject(merged) : undefined,
    conversation: s.conversationId ? { id: s.conversationId } : undefined,
    from: s.bot ?? undefined,
    replyToId: s.replyToActivityId ?? undefined,
    type: "message",
  };
}

function buildUpdateActivity(
  msg: TeamsMessageBody | TeamsOutboundActivity | string,
): TeamsOutboundActivity {
  if (typeof msg !== "string" && "type" in msg && msg.type === "typing") {
    throw new Error("teamsChannel: cannot replace an activity with a typing indicator.");
  }
  const {
    channelData: _cd,
    conversation: _c,
    from: _f,
    recipient: _r,
    replyToId: _rt,
    type: _t,
    ...content
  } = P.normalizeTeamsPostInput(msg) as TeamsOutboundActivity;
  return { ...content, type: "message" };
}
