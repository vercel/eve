import type { TeamsChannelCredentials } from "#channels/teams/credentials.js";
export type { TeamsChannelCredentials } from "#channels/teams/credentials.js";
import type { ChannelEventContext, ChannelEventOf } from "#definitions/authoring/channel.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { TeamsInstrumentationMetadata } from "#channels/teams/index.js";
import {
  bindChannelSessionOperations,
  type BoundChannelRespondOptions,
  type BoundChannelSendOptions,
  type BoundChannelSessionOperations,
  type ChannelFrom,
  type ChannelResolveSession,
} from "#channel/channel-operations.js";
import { applyResolvedSessionKey } from "#channel/continuation-token.js";
import type { ChannelContext } from "#shared/channel-context.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
  type PromptResponse,
} from "#channel/inactive-prompt.js";
import type { ChannelInboundResult } from "#channel/inbound-result.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { ChannelContinuationOps } from "#definitions/authoring/channel.js";

import { createLogger, logError } from "#context/logging.js";
import {
  buildTeamsTurnMessage,
  collectTeamsFileParts,
  createTeamsFetchFile,
  normalizeTeamsFilesPolicy,
  type TeamsFilesConfig,
  type TeamsFilesPolicy,
} from "#channels/teams/attachments.js";
import {
  callTeamsConnectorApi,
  deriveTeamsContinuationToken,
  normalizeTeamsContinuationAddress,
  normalizeTeamsPostInput,
  replyToTeamsActivity,
  sendTeamsActivity,
  teamsContinuationToken,
  triggerTeamsTypingIndicator,
  updateTeamsActivity,
  type TeamsApiOptions,
  type TeamsApiResponse,
  type TeamsChannelAccount,
  type TeamsMention,
  type TeamsMessageBody,
  type TeamsOutboundActivity,
  type TeamsPostedActivity,
} from "#channels/teams/api.js";
import {
  answerTeamsAuthorizationReveal,
  readTeamsAuthorizationReveal,
  type TeamsAuthorizationReveal,
} from "#channels/teams/authorization.js";
import {
  defaultEvents,
  defaultOnMessage,
  defaultTeamsAuth,
  teamsMentionUser,
} from "#channels/teams/defaults.js";
import {
  deriveTeamsAnswers,
  isTeamsAnswerActivity,
  isTeamsToolApprovalResponseActivity,
  readTeamsInputContinuationToken,
  readTeamsInputReplyToActivityId,
  readTeamsToolApprovalPrompt,
  readTeamsInputPrompt,
  renderInactiveInputRequestMessage,
  teamsInvokeResponse,
} from "#channels/teams/hitl.js";
import {
  formatTeamsContextBlock,
  parseTeamsActivity,
  teamsThreadRootActivityId,
  type TeamsActivity,
  type TeamsConversationScope,
  type TeamsInboundContext,
  type TeamsInvokeActivity,
  type TeamsMessageActivity,
} from "#channels/teams/inbound.js";
import { verifyTeamsRequest, type VerifiedTeamsRequest } from "#channels/teams/verify.js";
import { readNonEmptyString } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { defineChannel, POST, type Channel } from "#definitions/authoring/channel.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import { teamsConversationSpace } from "#channels/teams/space.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";

const log = createLogger("teams.channel");

/** Pre-dispatch Teams context passed to invoke hooks. */
export interface TeamsContext {
  readonly teams: TeamsHandle;
  readonly thread: TeamsThread;
}

/** Options for a message send already bound to one Teams conversation or thread. */
export type TeamsSendOptions = BoundChannelSendOptions<TeamsChannelState>;

/** Options for an input response already bound to one Teams conversation or thread. */
export type TeamsRespondOptions = BoundChannelRespondOptions<TeamsChannelState>;

/**
 * Operations on the session that owns one Teams conversation or channel thread,
 * keyed by the same continuation token eve dispatches the message to. `auth`
 * defaults to the message's sender.
 */
export interface TeamsSessionOperations extends BoundChannelSessionOperations<TeamsChannelState> {}

/**
 * Message-scoped context handed to `teamsChannel({ onMessage })`. Session
 * operations act on this message's conversation or thread, so a reset command
 * can call `ctx.clear()` or `ctx.end()` and return `null`.
 */
export interface TeamsInboundMessageContext extends TeamsContext, TeamsSessionOperations {
  /** Returns whether this message belongs to a thread with an active eve session. */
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
  /** A question's options, so its card can show the chosen label. */
  readonly options?: readonly Pick<InteractionOption, "id" | "label">[];
  readonly prompt: string;
}

/** JSON-serializable Teams channel state. */
export interface TeamsChannelState {
  /** Bot account captured from the inbound activity recipient. */
  bot: TeamsChannelAccount | null;
  channelId: string | null;
  conversationId: string | null;
  /** Teams conversation type (`personal`, `groupChat`, `channel`, or platform value). */
  conversationType: string | null;
  /** Activity id used for thread replies in channel/group contexts. */
  replyToActivityId: string | null;
  serviceUrl: string | null;
  teamId: string | null;
  tenantId: string | null;
  /** User account that triggered the latest turn/session. */
  triggeringUser: TeamsChannelAccount | null;
  /** @internal What the default sign-in flow posted for each open sign-in, by connection name. */
  pendingAuthActivityIds?: Record<string, string>;
  /** @internal Posted question and approval cards, by request id, until eve resolves them. */
  pendingPromptCards?: Record<string, TeamsPendingPromptCard>;
  /**
   * Teams account behind each principal that sent a message or answer. The
   * default handlers name who decided an approval and whom a sign-in is for.
   */
  approvalResponderAccounts?: Record<string, TeamsChannelAccount>;
}

/** Teams channel credentials. */

/**
 * Target accepted by `receive(teams, { target })` for proactive sessions.
 * `serviceUrl` and `conversationId` are required. Mutually exclusive:
 * `replyToActivityId` threads onto an existing activity, `initialMessage` posts
 * a new root that anchors non-personal threads.
 */
export interface TeamsReceiveTarget {
  /** Teams team/channel id, for channel conversations. */
  readonly channelId?: string;
  readonly conversationId: string;
  /** Teams conversation type (`personal`, `groupChat`, `channel`, or platform value). */
  readonly conversationType?: string;
  /** Root message posted before the session message. */
  readonly initialMessage?: string | TeamsMessageBody;
  /** Existing activity id to thread replies onto. */
  readonly replyToActivityId?: string;
  readonly serviceUrl: string;
  /** Teams team id, when targeting a team channel. */
  readonly teamId?: string;
  /** Teams tenant id, when known. */
  readonly tenantId?: string;
}

/** Result of an inbound Teams message hook. Return `null` to acknowledge without dispatching. */
export type TeamsInboundResult = ChannelInboundResult;

/** Result of a Teams HITL submission authorization hook. Return `null` to reject. */
export type TeamsAnswerResult = { readonly auth: SessionAuthContext | null } | null;

/** Result of a non-HITL Teams invoke hook. A `Response` returns verbatim, a plain object is JSON-encoded as the body, and `null`/`undefined` yields a 200 OK. */
export type TeamsInvokeResult = Record<string, unknown> | Response | null | undefined;

/** Sync or async {@link TeamsInvokeResult}. */

type TeamsEventHandler<T extends SessionEvent["type"]> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<TeamsEventContext>,
) => void | Promise<void>;

/** Event handlers supported by `teamsChannel({ events })`. */
export interface TeamsChannelEvents {
  readonly "interaction.opened"?: TeamsEventHandler<"interaction.opened">;
  readonly "interaction.settled"?: TeamsEventHandler<"interaction.settled">;
  readonly "turn.started"?: TeamsEventHandler<"turn.started">;
  readonly "call.requested"?: TeamsEventHandler<"call.requested">;
  readonly "call.progress"?: TeamsEventHandler<"call.progress">;
  readonly "call.settled"?: TeamsEventHandler<"call.settled">;
  readonly "content.completed"?: TeamsEventHandler<"content.completed">;
  readonly "content.delta"?: TeamsEventHandler<"content.delta">;
  readonly "turn.settled"?: TeamsEventHandler<"turn.settled">;
  readonly "session.ended"?: TeamsEventHandler<"session.ended">;
  readonly "delivery.settled"?: TeamsEventHandler<"delivery.settled">;
}

/** Context handed to {@link TeamsSessionKeyResolver}. */
export interface TeamsSessionKeyContext {
  /** Inbound Teams message activity. */
  readonly activity: TeamsMessageActivity;
  /** Default channel-local continuation token eve would otherwise use. */
  readonly defaultKey: string;
  /** Normalized conversation scope (`personal`, `groupChat`, `channel`, or `unknown`). */
  readonly scope: TeamsConversationScope;
}

/**
 * Resolves a custom channel-local continuation key for an inbound Teams
 * message. Return `null` or `undefined` to fall back to `context.defaultKey`.
 */
export type TeamsSessionKeyResolver = (
  context: TeamsSessionKeyContext,
) => string | null | undefined | Promise<string | null | undefined>;

/** Preset session-keying rules for Teams personal and shared conversations. */
export interface TeamsSessionKeyPresets {
  /** Personal (1:1) chat scoping. `"conversation"` reuses one session (default); `"message"` starts one per inbound message. */
  readonly personal?: "conversation" | "message";
  /** Shared channel and group chat scoping. `"thread"` shares one session per thread (default); `"speaker"` isolates per user. */
  readonly shared?: "thread" | "speaker";
}

/**
 * Session-keying strategy for `teamsChannel()`. `"thread"` uses conversation /
 * thread defaults; `"speaker"` isolates shared threads per user; a
 * {@link TeamsSessionKeyPresets} object configures personal and shared scoping
 * independently; a resolver function overrides the continuation token directly.
 */
export type TeamsSessionKey =
  | "thread"
  | "speaker"
  | TeamsSessionKeyPresets
  | TeamsSessionKeyResolver;

/** Configuration for {@link teamsChannel}. */
export interface TeamsChannelConfig {
  /** Adaptive Card schema version emitted for HITL input and connection-auth cards. Defaults to `"1.5"`. */
  readonly adaptiveCardVersion?: string;
  /** Shared Connector API options (fetch override, login base URL). Credentials come from {@link credentials}. */
  readonly api?: Omit<TeamsApiOptions, "credentials">;
  /** Bot Connector credentials (app id/password, tenant id, custom token provider, or a webhook verifier). Falls back to `MICROSOFT_APP_*`/`TEAMS_APP_*` env vars when omitted. */
  readonly credentials?: TeamsChannelCredentials;
  /** Overrides merged over the built-in event handlers (typing, replies, HITL cards, auth cards, terminal errors). */
  readonly events?: TeamsChannelEvents;
  /** Inbound attachment handling. File ingestion is off unless `enabled: true`. */
  readonly files?: TeamsFilesConfig;
  /** Override the default webhook route path (`/eve/v1/teams`). */
  readonly route?: string;
  /**
   * Session-keying strategy for inbound Teams messages. Defaults to `"thread"`.
   * Pass `"speaker"`, `{ personal: "message", shared: "speaker" }`, or a
   * resolver function to customize channel-local continuation tokens.
   */
  readonly sessionKey?: TeamsSessionKey;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;

  /** Inbound message hook. Defaults to user-scoped auth and mention-gated dispatch outside personal chats. */
  onMessage?(
    ctx: TeamsInboundMessageContext,
    message: TeamsMessageActivity,
  ): TeamsInboundResult | Promise<TeamsInboundResult>;

  /** Authorizes HITL card submissions. Defaults to the submitting Teams user. */
  onAnswers?(
    ctx: TeamsContext,
    activity: TeamsInvokeActivity | TeamsMessageActivity,
  ): TeamsAnswerResult | Promise<TeamsAnswerResult>;

  /** Handler for non-HITL Teams invoke activities. Return a body, a Response, or `null`/`undefined` for a 200 OK. */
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

  /** Raw Bot Connector API escape hatch. */
  request(
    path: string,
    body: TeamsOutboundActivity | JsonObject,
    options?: TeamsRequestOptions,
  ): Promise<TeamsApiResponse>;
  /** Sends a Bot Framework activity to the current conversation. */
  sendActivity(
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  /** Sends a Bot Framework reply to the current thread anchor. Throws if no anchor is set (e.g. personal chats); use {@link sendActivity} there. */
  replyToActivity(
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  updateActivity(
    activityId: string,
    activity: TeamsMessageBody | TeamsOutboundActivity | string,
  ): Promise<TeamsPostedActivity>;
  /** Triggers Teams' typing indicator. The thread helper ignores failures. */
  startTyping(): Promise<void>;
}

/** Conversation-scoped Teams operations. */
export interface TeamsThread {
  /** Builds a Teams mention entity and matching text for one user. */
  mentionUser(user: { readonly id: string; readonly name?: string }): TeamsMention;
  post(message: string | TeamsMessageBody): Promise<TeamsPostedActivity>;
  /** Starts Teams' typing indicator. Ignores failures. */
  startTyping(): Promise<void>;
  update(activityId: string, message: string | TeamsMessageBody): Promise<TeamsPostedActivity>;
}

/** Options for {@link TeamsHandle.request}. */
export interface TeamsRequestOptions {
  /** HTTP verb for the raw Connector call. Defaults to `POST`. */
  readonly method?: "DELETE" | "GET" | "POST" | "PUT";
}

/** Concrete return type of {@link teamsChannel}. */
export interface TeamsChannel extends Channel<
  TeamsChannelState,
  TeamsReceiveTarget,
  TeamsInstrumentationMetadata
> {}

/** Teams channel factory for Bot Framework Activities and proactive messages. */
export function teamsChannel(config: TeamsChannelConfig = {}): TeamsChannel {
  const filesPolicy = normalizeTeamsFilesPolicy(config.files);
  const onMessage = config.onMessage ?? defaultOnMessage;
  const onAnswers =
    config.onAnswers ?? (config.onMessage === undefined ? defaultOnAnswers : dropUnmappedAnswer);
  const mergedEvents: TeamsChannelEvents = { ...defaultEvents, ...config.events };

  return defineChannel<
    TeamsChannelState,
    TeamsChannelContext,
    TeamsReceiveTarget,
    TeamsInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    uploadPolicy: config.files?.uploadPolicy,
    state: initialTeamsState(),
    fetchFile: createTeamsFetchFile(filesPolicy, {
      ...config.api,
      credentials: config.credentials,
    }),
    metadata: (state) => ({
      channelId: state.channelId,
      conversationType: state.conversationType,
      teamId: state.teamId,
    }),
    audience: ({ state }) => teamsAudience(state.conversationType),
    space: ({ state }) => teamsConversationSpace(state),

    context(state, session) {
      return rebuildTeamsContext(state, session, config);
    },

    deliver(
      payload,
      channel: TeamsChannelContext & { readonly session: ChannelContext["session"] },
    ) {
      const state = payload.state;
      const cards = state?.pendingPromptCards;
      if (cards !== undefined) {
        channel.state.pendingPromptCards = {
          ...cards,
          ...channel.state.pendingPromptCards,
        };
      }
      const caller = payload.auth !== undefined ? payload.auth : channel.session.auth.current;
      const sender = payload.message === undefined ? undefined : state?.triggeringUser;
      const responders =
        caller !== null && sender !== undefined && sender !== null
          ? { ...state?.approvalResponderAccounts, [caller.principalId]: sender }
          : state?.approvalResponderAccounts;
      if (responders !== undefined) {
        channel.state.approvalResponderAccounts = {
          ...channel.state.approvalResponderAccounts,
          ...responders,
        };
      }
    },

    routes: [
      POST<TeamsChannelState>(
        config.route ?? "/eve/v1/teams",
        async (req, { from, resolveSession, waitUntil }) => {
          const verified = await verifyInbound(req, config.credentials);
          if (verified === null) return new Response("unauthorized", { status: 401 });

          let raw: JsonObject;
          try {
            raw = parseJsonObject(JSON.parse(verified.body) as unknown);
          } catch (error) {
            log.warn("inbound Teams body is not valid JSON", { error });
            return teamsOk();
          }

          if (verified.serviceUrl !== undefined && raw.serviceUrl !== verified.serviceUrl) {
            log.warn("Teams activity service URL does not match the verified token.");
            return new Response("unauthorized", { status: 401 });
          }
          const activity = parseTeamsActivity(raw);
          if (activity === null) return teamsOk();

          if (activity.type === "message") {
            waitUntil(
              isTeamsAnswerActivity(activity)
                ? dispatchAnswers({ activity, config, from, onAnswers }).then((answer) =>
                    answer?.outcome === "inactive" ? answer.retirement : undefined,
                  )
                : dispatchMessage({
                    activity,
                    config,
                    filesPolicy,
                    onMessage,
                    from,
                    resolveSession,
                  }),
            );
            return teamsOk();
          }

          if (activity.type === "invoke") {
            return handleInvoke({
              activity,
              config,
              onAnswers,
              resolveSession,
              waitUntil,
              from,
            });
          }

          return teamsOk();
        },
      ),
    ],

    async receive({ message, target, ...send }, { from }) {
      const receiveTarget = target as Partial<TeamsReceiveTarget>;
      const serviceUrl = readNonEmptyString(receiveTarget.serviceUrl);
      const conversationId = readNonEmptyString(receiveTarget.conversationId);
      if (!serviceUrl || !conversationId) {
        throw new Error(
          "teamsChannel().receive requires target.serviceUrl and target.conversationId.",
        );
      }

      const conversationType = readNonEmptyString(receiveTarget.conversationType) ?? null;
      let replyToActivityId = readNonEmptyString(receiveTarget.replyToActivityId) ?? null;
      const initialMessage = receiveTarget.initialMessage;
      if (initialMessage !== undefined && replyToActivityId !== null) {
        throw new Error(
          "teamsChannel().receive: `replyToActivityId` and `initialMessage` are mutually exclusive.",
        );
      }

      const state: TeamsChannelState = {
        ...initialTeamsState(),
        channelId: readNonEmptyString(receiveTarget.channelId) ?? null,
        conversationId,
        conversationType,
        replyToActivityId,
        serviceUrl,
        teamId: readNonEmptyString(receiveTarget.teamId) ?? null,
        tenantId: readNonEmptyString(receiveTarget.tenantId) ?? null,
      };

      if (initialMessage !== undefined) {
        const ctx = buildTeamsBinding({ config, state });
        const posted = await ctx.thread.post(initialMessage);
        if (conversationType !== "personal" && posted.id) {
          replyToActivityId = posted.id;
          state.replyToActivityId = posted.id;
        }
      }

      return from(
        teamsContinuationToken({
          conversationId,
          replyToActivityId,
          tenantId: state.tenantId,
        }),
      ).send(message, { ...send, state });
    },

    events: mergedEvents,
  });
}

function teamsAudience(conversationType: string | null): ChannelAudience {
  if (conversationType === "personal" || conversationType === "groupChat") return "private";
  return "unknown";
}

function rebuildTeamsContext(
  state: TeamsChannelState,
  session: ChannelContext,
  config: TeamsChannelConfig,
): TeamsChannelContext {
  const binding = buildTeamsBinding({ config, session, state });
  return {
    ...binding,
    adaptiveCardVersion: config.adaptiveCardVersion ?? "1.5",
    state,
  };
}

function buildTeamsBinding(input: {
  readonly config: TeamsChannelConfig;
  readonly session?: ChannelContext;
  readonly state: TeamsChannelState;
}): TeamsContext {
  const teams = buildTeamsHandle(input);
  return {
    teams,
    thread: {
      mentionUser: teamsMentionUser,
      post(message) {
        return teams.sendActivity(message);
      },
      async startTyping() {
        try {
          await teams.startTyping();
        } catch (error) {
          logError(log, "Teams typing indicator failed — swallowed", error);
        }
      },
      update(activityId, message) {
        return teams.updateActivity(activityId, message);
      },
    },
  };
}

function buildTeamsHandle(input: {
  readonly config: TeamsChannelConfig;
  readonly session?: ChannelContext;
  readonly state: TeamsChannelState;
}): TeamsHandle {
  const state = input.state;
  const api = input.config.api;
  const credentials = input.config.credentials;

  function requireAddress(): { readonly conversationId: string; readonly serviceUrl: string } {
    const conversationId = state.conversationId ?? "";
    const serviceUrl = state.serviceUrl ?? "";
    if (!conversationId || !serviceUrl) {
      throw new Error("teamsChannel: missing serviceUrl or conversationId for outbound message.");
    }
    return { conversationId, serviceUrl };
  }

  function anchor(posted: TeamsPostedActivity): void {
    if (!posted.id || state.replyToActivityId || state.conversationType === "personal") return;
    state.replyToActivityId = posted.id;
    const conversationId = state.conversationId;
    if (conversationId) {
      const currentToken = input.session?.continuation?.token;
      const defaultUnanchored = teamsContinuationToken({
        conversationId,
        replyToActivityId: null,
        tenantId: state.tenantId,
      });
      const shouldAlias =
        typeof input.config.sessionKey !== "function" ||
        currentToken === undefined ||
        currentToken === defaultUnanchored;
      if (shouldAlias) {
        const baseToken = teamsContinuationToken({
          conversationId,
          replyToActivityId: posted.id,
          tenantId: state.tenantId,
        });
        input.session?.continuation?.alias(
          deriveTeamsContinuationToken({
            baseToken,
            isPersonal: false,
            sessionKey: input.config.sessionKey,
            speakerId: state.triggeringUser?.aadObjectId ?? state.triggeringUser?.id,
          }),
        );
      }
    }
  }

  async function send(activity: TeamsMessageBody | TeamsOutboundActivity | string) {
    const address = requireAddress();
    const body = buildOutboundActivity(state, activity);
    const posted =
      state.replyToActivityId !== null
        ? await replyToTeamsActivity({
            ...api,
            body,
            credentials,
            activityId: state.replyToActivityId,
            conversationId: address.conversationId,
            serviceUrl: address.serviceUrl,
          })
        : await sendTeamsActivity({
            ...api,
            body,
            credentials,
            conversationId: address.conversationId,
            serviceUrl: address.serviceUrl,
          });
    anchor(posted);
    return posted;
  }

  return {
    channelId: state.channelId ?? undefined,
    conversationId: state.conversationId ?? "",
    conversationType: state.conversationType ?? undefined,
    replyToActivityId: state.replyToActivityId ?? undefined,
    serviceUrl: state.serviceUrl ?? "",
    teamId: state.teamId ?? undefined,
    tenantId: state.tenantId ?? undefined,
    request(path, body, options) {
      const address = requireAddress();
      return callTeamsConnectorApi({
        ...api,
        body,
        credentials,
        method: options?.method,
        path,
        serviceUrl: address.serviceUrl,
      });
    },
    sendActivity: send,
    replyToActivity(activity) {
      const address = requireAddress();
      const activityId = state.replyToActivityId ?? "";
      if (!activityId) throw new Error("teamsChannel: missing reply activity id.");
      return replyToTeamsActivity({
        ...api,
        body: buildOutboundActivity(state, activity),
        credentials,
        activityId,
        conversationId: address.conversationId,
        serviceUrl: address.serviceUrl,
      });
    },
    updateActivity(activityId, activity) {
      const address = requireAddress();
      return updateTeamsActivity({
        ...api,
        body: buildUpdateActivity(state, activity),
        credentials,
        activityId,
        conversationId: normalizeTeamsContinuationAddress({
          conversationId: address.conversationId,
        }).conversationId,
        serviceUrl: address.serviceUrl,
      });
    },
    async startTyping() {
      const address = requireAddress();
      await triggerTeamsTypingIndicator({
        ...api,
        credentials,
        conversationId: address.conversationId,
        serviceUrl: address.serviceUrl,
      });
    },
  };
}

async function verifyInbound(
  req: Request,
  credentials: TeamsChannelCredentials | undefined,
): Promise<VerifiedTeamsRequest | null> {
  try {
    return await verifyTeamsRequest(req, {
      appId: credentials?.webhookVerifier ? undefined : credentials?.appId,
      webhookVerifier: credentials?.webhookVerifier,
    });
  } catch (error) {
    log.warn("teams inbound verification failed", { error });
    return null;
  }
}

async function dispatchMessage(input: {
  readonly activity: TeamsMessageActivity;
  readonly from: ChannelFrom<TeamsChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly config: TeamsChannelConfig;
  readonly filesPolicy: TeamsFilesPolicy;
  readonly onMessage: NonNullable<TeamsChannelConfig["onMessage"]>;
}): Promise<void> {
  const state = stateFromActivity(input.activity);
  const binding = buildTeamsBinding({ config: input.config, state });
  const baseKey = stateToken(state);
  const speakerId = input.activity.from.aadObjectId ?? input.activity.from.id;
  const personalPreset =
    typeof input.config.sessionKey === "object" && input.config.sessionKey !== null
      ? input.config.sessionKey.personal
      : undefined;
  const sharedPreset =
    input.config.sessionKey === "speaker"
      ? "speaker"
      : typeof input.config.sessionKey === "object" && input.config.sessionKey !== null
        ? input.config.sessionKey.shared
        : undefined;
  if (input.activity.scope === "personal" && personalPreset === "message" && !input.activity.id) {
    log.warn("dropped Teams personal message: sessionKey personal=message requires activity.id");
    return;
  }
  if (input.activity.scope !== "personal" && sharedPreset === "speaker" && !speakerId) {
    log.warn("dropped Teams message: sessionKey speaker mode requires sender identity");
    return;
  }
  const defaultKey = deriveTeamsContinuationToken({
    activityId: input.activity.id,
    baseToken: baseKey,
    isPersonal: input.activity.scope === "personal",
    sessionKey: input.config.sessionKey,
    speakerId,
  });
  const rawResolved =
    typeof input.config.sessionKey === "function"
      ? await input.config.sessionKey({
          activity: input.activity,
          defaultKey,
          scope: input.activity.scope,
        })
      : undefined;
  const conversationPrefix = teamsConversationTokenPrefix(
    input.activity.tenantId,
    input.activity.conversation.id,
  );
  const resolved = applyResolvedSessionKey(rawResolved, defaultKey);
  const continuationToken =
    resolved === defaultKey || resolved.startsWith(conversationPrefix)
      ? resolved
      : `${conversationPrefix}key:${encodeURIComponent(resolved)}`;
  const sessionOperations = bindChannelSessionOperations({
    address: continuationToken,
    defaultAuth: defaultTeamsAuth(input.activity),
    from: input.from,
    resolveSession: input.resolveSession,
    respondState: (patch, auth) =>
      auth === null
        ? patch
        : {
            ...patch,
            approvalResponderAccounts: {
              ...patch?.approvalResponderAccounts,
              [auth.principalId]: input.activity.from,
            },
          },
    state,
  });
  const ctx: TeamsInboundMessageContext = {
    ...binding,
    ...sessionOperations,
    isSubscribed: async () => (await sessionOperations.resolveSession()) !== undefined,
  };

  let result: TeamsInboundResult;
  try {
    result = await input.onMessage(ctx, input.activity);
  } catch (error) {
    log.error("Teams message handler failed", { error });
    return;
  }
  if (result === null || result === undefined) return;

  const fileParts = collectTeamsFileParts(input.activity.attachments, input.filesPolicy);
  const turnMessage = buildTeamsTurnMessage(input.activity.text, fileParts);
  const inboundContext: TeamsInboundContext = {
    activityId: input.activity.id,
    botId: input.activity.recipient.id,
    channelId: input.activity.teamsChannelId,
    conversationId: input.activity.conversation.id,
    conversationType: input.activity.conversationType,
    isMentioned: input.activity.isBotMentioned,
    scope: input.activity.scope,
    teamId: input.activity.teamId,
    tenantId: input.activity.tenantId,
    userId: input.activity.from.id,
    userName: input.activity.from.name,
  };
  const channelContext = result.context ?? [];

  try {
    await input.from(continuationToken).send(turnMessage, {
      auth: result.auth,
      context: [formatTeamsContextBlock(inboundContext), ...channelContext],
      history: result.history,
      state,
      title: result.title,
      ...(result.turnPolicy !== undefined && { turnPolicy: result.turnPolicy }),
    });
  } catch (error) {
    log.error("Teams message delivery failed", { error });
  }
}

async function handleInvoke(input: {
  readonly activity: TeamsInvokeActivity;
  readonly from: ChannelFrom<TeamsChannelState>;
  readonly config: TeamsChannelConfig;
  readonly onAnswers: NonNullable<TeamsChannelConfig["onAnswers"]>;
  readonly resolveSession: ChannelResolveSession;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Promise<Response> {
  const reveal = readTeamsAuthorizationReveal(input.activity);
  if (reveal !== null) return Response.json(await revealAuthorization({ ...input, reveal }));
  if (isTeamsAnswerActivity(input.activity)) {
    const answer = await dispatchAnswers({
      activity: input.activity,
      config: input.config,
      onAnswers: input.onAnswers,
      from: input.from,
    });
    if (answer?.outcome !== "inactive") return Response.json(teamsInvokeResponse());
    input.waitUntil(answer.retirement);
    return Response.json(teamsInvokeResponse({ message: INACTIVE_REQUEST_NOTICE }));
  }

  if (input.config.onInvoke === undefined) return teamsOk();
  const ctx = buildTeamsBinding({ config: input.config, state: stateFromActivity(input.activity) });
  const result = await input.config.onInvoke(ctx, input.activity);
  if (result instanceof Response) return result;
  if (result && typeof result === "object") return Response.json(result);
  return teamsOk();
}

async function revealAuthorization(input: {
  readonly activity: TeamsInvokeActivity;
  readonly config: TeamsChannelConfig;
  readonly onAnswers: NonNullable<TeamsChannelConfig["onAnswers"]>;
  readonly resolveSession: ChannelResolveSession;
  readonly reveal: TeamsAuthorizationReveal;
}): Promise<JsonObject> {
  const state = stateFromActivity(input.activity);
  const ctx = buildTeamsBinding({ config: input.config, state });
  let auth: SessionAuthContext | null = null;
  try {
    auth = (await input.onAnswers(ctx, input.activity))?.auth ?? null;
  } catch (error) {
    log.error("Teams sign-in press authorization failed", { error });
  }
  const token = cardContinuationToken(
    input.activity,
    state,
    input.reveal.replyToActivityId ?? null,
    input.reveal.continuationToken ?? null,
    input.config.sessionKey,
  );
  if (token === null) return teamsInvokeResponse({ message: "This sign-in is no longer active." });
  return await answerTeamsAuthorizationReveal({
    adaptiveCardVersion: input.config.adaptiveCardVersion ?? "1.5",
    auth,
    presser: input.activity.from,
    resolveSession: () => input.resolveSession(token),
    reveal: input.reveal,
  });
}

async function dispatchAnswers(input: {
  readonly activity: TeamsInvokeActivity | TeamsMessageActivity;
  readonly from: ChannelFrom<TeamsChannelState>;
  readonly config: TeamsChannelConfig;
  readonly onAnswers: NonNullable<TeamsChannelConfig["onAnswers"]>;
}): Promise<PromptResponse | undefined> {
  const answers = deriveTeamsAnswers(input.activity as TeamsActivity);
  if (answers.length === 0) return undefined;
  const state = stateFromActivity(input.activity);
  const ctx = buildTeamsBinding({ config: input.config, state });
  let result: TeamsAnswerResult;
  try {
    result = await input.onAnswers(ctx, input.activity);
  } catch (error) {
    log.error("Teams input response authorization failed", { error });
    return undefined;
  }
  if (result === null) return undefined;
  const auth = result.auth;
  const activity = input.activity;
  const targetToken = cardContinuationToken(
    activity,
    state,
    readTeamsInputReplyToActivityId(activity),
    readTeamsInputContinuationToken(activity),
    input.config.sessionKey,
  );
  if (targetToken === null) return undefined;
  return respondOrRetireInactivePrompt(
    () =>
      input.from(targetToken).respond(answers, {
        auth,
        state: answerStatePatch(activity, auth),
      }),
    {
      async retirePrompt(label) {
        if (activity.replyToId === undefined) return;
        await ctx.thread.update(
          activity.replyToId,
          renderInactiveInputRequestMessage(readTeamsInputPrompt(activity), label),
        );
      },
    },
    log,
  );
}

function stateFromActivity(
  activity: TeamsMessageActivity | TeamsInvokeActivity,
): TeamsChannelState {
  const address = normalizeTeamsContinuationAddress({
    conversationId: activity.conversation.id,
    replyToActivityId: teamsThreadRootActivityId(activity),
  });
  return {
    bot: activity.recipient,
    channelId: activity.teamsChannelId ?? null,
    conversationId: activity.conversation.id,
    conversationType: activity.conversationType ?? activity.scope,
    pendingAuthActivityIds: {},
    replyToActivityId: address.replyToActivityId,
    serviceUrl: activity.serviceUrl,
    teamId: activity.teamId ?? null,
    tenantId: activity.tenantId ?? null,
    triggeringUser: activity.from,
  };
}

function teamsConversationTokenPrefix(
  tenantId: string | null | undefined,
  conversationId: string,
): string {
  const normalized = normalizeTeamsContinuationAddress({ conversationId }).conversationId;
  return `${encodeURIComponent(tenantId ?? "_")}:${encodeURIComponent(normalized)}:`;
}

function isSharedSpeakerSessionKey(sessionKey: TeamsChannelConfig["sessionKey"]): boolean {
  return (
    sessionKey === "speaker" ||
    (typeof sessionKey === "object" && sessionKey !== null && sessionKey.shared === "speaker")
  );
}

function cardContinuationToken(
  activity: TeamsMessageActivity | TeamsInvokeActivity,
  state: TeamsChannelState,
  replyToActivityId: string | null,
  explicitToken: string | null = null,
  sessionKey?: TeamsChannelConfig["sessionKey"],
): string | null {
  const requiresSpeaker = activity.scope !== "personal" && isSharedSpeakerSessionKey(sessionKey);
  const senderId = activity.from.aadObjectId ?? activity.from.id;
  const requiredSpeakerSuffix = requiresSpeaker
    ? senderId
      ? `:speaker:${encodeURIComponent(senderId)}`
      : null
    : undefined;
  if (requiredSpeakerSuffix === null) {
    log.warn("dropped Teams card callback: speaker mode requires sender identity");
    return null;
  }
  if (explicitToken !== null && explicitToken.length > 0) {
    const requiredPrefix = teamsConversationTokenPrefix(
      activity.tenantId ?? state.tenantId,
      activity.conversation.id,
    );
    if (
      explicitToken.startsWith(requiredPrefix) &&
      (requiredSpeakerSuffix === undefined || explicitToken.endsWith(requiredSpeakerSuffix))
    ) {
      return explicitToken;
    }
    log.warn("dropped Teams card callback: continuationToken outside activity scope");
    return null;
  }
  const baseToken =
    replyToActivityId === null
      ? stateToken(state)
      : teamsContinuationToken({
          conversationId: activity.conversation.id,
          replyToActivityId,
          tenantId: activity.tenantId,
        });
  return requiresSpeaker
    ? deriveTeamsContinuationToken({
        baseToken,
        isPersonal: false,
        sessionKey,
        speakerId: senderId,
      })
    : baseToken;
}

function answerStatePatch(
  activity: TeamsInvokeActivity | TeamsMessageActivity,
  auth: SessionAuthContext | null,
): Partial<TeamsChannelState> | undefined {
  if (auth?.principalId === undefined) return undefined;
  if (!isTeamsToolApprovalResponseActivity(activity)) {
    return { approvalResponderAccounts: { [auth.principalId]: activity.from } };
  }
  const requestId = deriveTeamsAnswers(activity)[0]?.interactionId;
  const activityId = activity.replyToId;
  if (requestId === undefined || activityId === undefined) {
    return { approvalResponderAccounts: { [auth.principalId]: activity.from } };
  }
  return {
    approvalResponderAccounts: { [auth.principalId]: activity.from },
    pendingPromptCards: {
      [requestId]: {
        activityId,
        prompt: readTeamsToolApprovalPrompt(activity) ?? "Tool approval",
      },
    },
  };
}

function defaultOnAnswers(
  _ctx: TeamsContext,
  activity: TeamsInvokeActivity | TeamsMessageActivity,
): TeamsAnswerResult {
  return { auth: defaultTeamsAuth(activity) };
}

function dropUnmappedAnswer(): null {
  log.warn(
    "dropped a Teams input response: onMessage is customized but onAnswers is not; set onAnswers to accept card submissions",
  );
  return null;
}

function initialTeamsState(): TeamsChannelState {
  return {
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
  };
}

function stateToken(state: TeamsChannelState): string {
  const conversationId = state.conversationId ?? "";
  if (!conversationId) throw new Error("teamsChannel: missing conversation id.");
  return teamsContinuationToken({
    conversationId,
    replyToActivityId: state.replyToActivityId,
    tenantId: state.tenantId,
  });
}

function buildOutboundActivity(
  state: TeamsChannelState,
  message: TeamsMessageBody | TeamsOutboundActivity | string,
): TeamsOutboundActivity {
  if (typeof message !== "string" && "type" in message && message.type === "typing") {
    return message;
  }

  const body = normalizeTeamsPostInput(message);
  const channelData = mergeChannelData(state, body.channelData);
  return {
    ...body,
    channelData,
    conversation: state.conversationId ? { id: state.conversationId } : undefined,
    from: state.bot ?? undefined,
    replyToId: state.replyToActivityId ?? undefined,
    type: "message",
  };
}

function buildUpdateActivity(
  _state: TeamsChannelState,
  message: TeamsMessageBody | TeamsOutboundActivity | string,
): TeamsOutboundActivity {
  if (typeof message !== "string" && "type" in message && message.type === "typing") {
    throw new Error("teamsChannel: cannot replace an activity with a typing indicator.");
  }
  const body = normalizeTeamsPostInput(message);
  const {
    channelData: _channelData,
    conversation: _conversation,
    from: _from,
    recipient: _recipient,
    replyToId: _replyToId,
    type: _type,
    ...content
  } = body as TeamsOutboundActivity;
  return { ...content, type: "message" };
}

function mergeChannelData(
  state: TeamsChannelState,
  channelData: JsonObject | undefined,
): JsonObject | undefined {
  const merged: Record<string, unknown> = { ...channelData };
  if (state.tenantId) merged.tenant = { id: state.tenantId };
  if (state.teamId) merged.team = { id: state.teamId };
  if (state.channelId) merged.channel = { id: state.channelId };
  return Object.keys(merged).length > 0 ? parseJsonObject(merged) : undefined;
}

function teamsOk(): Response {
  return new Response("ok", { status: 200 });
}
