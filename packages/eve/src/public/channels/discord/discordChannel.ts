import type { DiscordChannelCredentials } from "#public/channels/discord/credentials.js";
export type { DiscordChannelCredentials } from "#public/channels/discord/credentials.js";
import type { ChannelEventContext, ChannelEventOf } from "#public/definitions/channel.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { DiscordInstrumentationMetadata } from "#public/channels/discord/index.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type { ChannelFrom, ChannelResolveSession } from "#channel/channel-operations.js";
import type { ChannelContext } from "#shared/channel-context.js";
import {
  INACTIVE_REQUEST_NOTICE,
  respondOrRetireInactivePrompt,
} from "#channel/inactive-prompt.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";
import type { ChannelContinuationOps } from "#public/definitions/channel.js";
import { createLogger, logError } from "#internal/logging.js";
import {
  callDiscordApi,
  createDiscordFollowupMessage,
  deleteDiscordOriginalResponse,
  discordContinuationToken,
  editDiscordOriginalResponse,
  resolveDiscordBotToken,
  sendDiscordChannelMessage,
  splitDiscordMessageContent,
  triggerDiscordTypingIndicator,
  type DiscordApiOptions,
  type DiscordApiResponse,
  type DiscordMessageBody,
  type DiscordPostedMessage,
} from "#public/channels/discord/api.js";
import {
  answerInteractionKey,
  defaultDiscordAuth,
  defaultEvents,
  defaultOnCommand,
  deleteDiscordWebhookOriginal,
  editDiscordPromptMessage,
  editDiscordResolvedPrompt,
} from "#public/channels/discord/defaults.js";
import {
  deriveComponentAnswers,
  deriveModalAnswers,
  buildFreeformModalResponse,
  isDiscordFreeformComponent,
  pendingInteractionLabel,
  renderPendingInteractionComponents,
} from "#public/channels/discord/hitl.js";
import {
  answerDiscordAuthorizationReveal,
  readDiscordAuthorizationReveal,
  type DiscordAuthorizationReveal,
} from "#public/channels/discord/authorization.js";
import {
  commandInteractionMessage,
  DISCORD_EPHEMERAL_MESSAGE_FLAG,
  DISCORD_INTERACTION_RESPONSE_TYPE,
  DISCORD_INTERACTION_TYPE,
  formatDiscordContextBlock,
  parseDiscordInteraction,
  type DiscordCommandInteraction,
  type DiscordComponentInteraction,
  type DiscordInteraction,
  type DiscordModalSubmitInteraction,
} from "#public/channels/discord/inbound.js";
import {
  discordDeferredJson,
  discordJson,
  discordJsonBody,
  isEphemeralInteractionMessage,
  readMessageComponents,
  readMessageContent,
} from "#public/channels/discord/responses.js";
import {
  createDiscordGatewayRoute,
  type DiscordGatewayConfig,
} from "#public/channels/discord/messages.js";
import { verifyDiscordInbound } from "#public/channels/discord/verifyInbound.js";
import { readNonEmptyString } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import {
  defineChannel,
  POST,
  type Channel,
  type ChannelDelivery,
} from "#public/definitions/channel.js";
import {
  createDiscordFetchFile,
  discordCommandContent,
} from "#public/channels/discord/attachments.js";
import type { ValidatedAnswer } from "#shared/input.js";
import type { InteractionOption } from "#protocol/session-events/families/interaction.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import {
  discordAudience,
  discordConversationSpace,
  discordInstrumentationMetadata,
} from "./audience.js";

const log = createLogger("discord.channel");

/** Pre-dispatch Discord context passed to inbound command hooks. */
export interface DiscordContext {
  readonly discord: DiscordHandle;
}

/** Context passed to `discordChannel({ onAnswers })` before eve answers the pending request. */
export interface DiscordAnswerContext extends DiscordContext {
  /** Auth derived from the Discord user who pressed or submitted, as `defaultDiscordAuth` builds it. */
  readonly defaultAuth: SessionAuthContext;
}

/** Channel-owned Discord context returned by `context()`. */
export type DiscordChannelContext = DiscordContext & { state: DiscordChannelState };

/** Event-handler Discord context, including continuation routing. */
export interface DiscordEventContext extends DiscordChannelContext, ChannelContinuationOps {}

/** JSON-serializable Discord channel state. */
export interface DiscordChannelState {
  audience?: ChannelAudience;
  /** Discord channel id. */
  channelId: string | null;
  /** Discord message id once anchored, or an interaction placeholder before the first reply. */
  conversationId: string | null;
  /** Discord guild id, when the interaction was invoked in a guild. */
  guildId: string | null;
  /** The Discord channel type the interaction came from, such as 1 for a DM. */
  channelType?: number;
  /** Discord application id from the inbound interaction. */
  applicationId: string | null;
  /** @internal Latest interaction token; read it from the Discord handle. Absent means none. */
  interactionToken?: string | null;
  /** @internal Whether the deferred original interaction response was edited. Absent means no. */
  initialResponseSent?: boolean;
  /** @internal Whether `conversationId` is a real Discord message id. Absent means no. */
  hasMessageAnchor?: boolean;
  /** @internal Posted prompts with components, keyed by requestId, until eve resolves them. */
  hitlPrompts?: Record<string, DiscordHitlPrompt>;
  ephemeral?: boolean;
  settledHitlPrompts?: Record<string, DiscordSettledHitlPrompt>;
  answerInteractions?: Record<string, DiscordAnswerInteractionRef>;
  incomingAnswer?: DiscordIncomingAnswer;
  /** @internal The sign-ins the default flow posted for, by connection name. */
  pendingSignIns?: Record<string, string>;
  /** @internal The Discord user who sent a delivery's message, command, or answer. */
  triggeringUserId?: string;
  /** @internal The Discord user behind each principal that sent or answered, so an answered prompt can name them. */
  usersByPrincipal?: Record<string, string>;
}

/** What a posted prompt needs so its message can be edited once eve resolves it. */
export interface DiscordHitlPrompt {
  readonly content: string;
  readonly messageId: string;
  readonly options: readonly Pick<InteractionOption, "id" | "label">[];
  readonly ephemeral?: boolean;
  readonly sourceApplicationId?: string;
  readonly sourceInteractionToken?: string;
  readonly sourceIsOriginalResponse?: boolean;
}

export interface DiscordSettledHitlPrompt {
  readonly content: string;
  readonly ephemeral?: boolean;
  readonly label: string;
  readonly messageId: string;
}

export interface DiscordAnswerInteractionRef {
  readonly applicationId: string;
  readonly ephemeralPrompt: boolean;
  readonly token: string;
}

export interface DiscordIncomingAnswer {
  readonly applicationId: string;
  readonly ephemeralPrompt: boolean;
  readonly interactionIds: readonly string[];
  readonly pendingPromptEdited: boolean;
  readonly token: string;
}

/** Discord channel credentials. */

/** Target accepted by `receive(discord, { target })` for proactive sessions. */
export interface DiscordReceiveTarget {
  readonly channelId: string;
  readonly conversationId?: string;
  readonly initialMessage?: string | DiscordMessageBody;
}

/**
 * Result of an inbound Discord command hook. Return `null` to acknowledge the
 * interaction without dispatching the agent.
 * - `auth`: session auth context for the dispatched turn, or `null` for anonymous.
 * - `ephemeral`: when `true`, the deferred reply is visible only to the invoking user.
 * - `context`: model-visible context lines appended after the Discord context block.
 * - `title`: workflow run title override that does not change model input.
 */
export type DiscordCommandResult = {
  readonly auth: SessionAuthContext | null;
  readonly ephemeral?: boolean;
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  readonly title?: string;
  /** How this one command treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;

/** Sync or async {@link DiscordCommandResult}. */

/** Result of {@link DiscordChannelConfig.onAnswers}: `{ auth }` to accept the answer, or `null` to drop it. */
export type DiscordAnswerResult = { readonly auth: SessionAuthContext | null } | null;

/** A Discord interaction that answers a pending request: a button press, a select, or a modal submission. */
export type DiscordAnswerInteraction = DiscordComponentInteraction | DiscordModalSubmitInteraction;

type DiscordEventHandler<T extends SessionEvent["type"]> = (
  event: ChannelEventOf<T>,
  ctx: ChannelEventContext<DiscordEventContext>,
) => void | Promise<void>;

/**
 * Per-event handlers for `discordChannel({ events })`. Supplied handlers override built-in
 * defaults per key; unspecified events keep their defaults. Each handler receives the event and
 * a `ctx` whose `channel` is the Discord context.
 */
export interface DiscordChannelEvents {
  readonly "turn.started"?: DiscordEventHandler<"turn.started">;
  readonly "call.requested"?: DiscordEventHandler<"call.requested">;
  readonly "call.progress"?: DiscordEventHandler<"call.progress">;
  readonly "call.settled"?: DiscordEventHandler<"call.settled">;
  readonly "content.completed"?: DiscordEventHandler<"content.completed">;
  readonly "content.delta"?: DiscordEventHandler<"content.delta">;
  readonly "interaction.opened"?: DiscordEventHandler<"interaction.opened">;
  readonly "interaction.settled"?: DiscordEventHandler<"interaction.settled">;
  readonly "turn.settled"?: DiscordEventHandler<"turn.settled">;
  readonly "session.ended"?: DiscordEventHandler<"session.ended">;
  readonly "delivery.settled"?: DiscordEventHandler<"delivery.settled">;
}

export type DiscordChannelInternalEvents = DiscordChannelEvents & {
  readonly "response.settled"?: DiscordEventHandler<"response.settled">;
};

/** Configuration for {@link discordChannel}. */
export interface DiscordChannelConfig {
  readonly api?: Omit<DiscordApiOptions, "credentials">;
  readonly credentials?: DiscordChannelCredentials;
  /** Override the default interaction route path (`/eve/v1/discord`). */
  readonly route?: string;
  /** Policy for accepted messages that arrive while a turn is active. */
  readonly turnPolicy?: TurnPolicy;

  /** Inbound command hook. Defaults to user-scoped Discord auth and dispatch. Return `{ auth }` to dispatch, or `null` to acknowledge without running the agent. */
  onCommand?(
    ctx: DiscordContext,
    interaction: DiscordCommandInteraction,
  ): DiscordCommandResult | Promise<DiscordCommandResult>;

  /**
   * Authorizes a button press, select, or modal submission before it answers a
   * pending request. Return `{ auth }` to accept the answer, or `null` to drop
   * it and keep the request pending. Thrown errors are logged and drop the
   * answer. Defaults to the interacting user's Discord auth. With a custom
   * `onCommand` and no `onAnswers`, every answer is dropped: set it to
   * give a person's answers the same principal, and gating, as their commands.
   */
  onAnswers?(
    ctx: DiscordAnswerContext,
    interaction: DiscordAnswerInteraction,
  ): DiscordAnswerResult | Promise<DiscordAnswerResult>;

  /**
   * Accepts ordinary messages (DMs, mentions, and thread follow-ups) that a
   * relay forwards from the Discord Gateway, such as `runDiscordGatewayRelay`
   * from `eve/experimental/channels/discord/gateway`. Mounts
   * `POST /eve/v1/discord/gateway`.
   */
  readonly gateway?: DiscordGatewayConfig;

  readonly events?: DiscordChannelEvents;
}

/** Low-level Discord handle exposed to hooks and event handlers. */
export interface DiscordHandle {
  /** Discord application id when known. */
  readonly applicationId: string | undefined;
  /** Discord channel id. */
  readonly channelId: string;
  /** Current eve conversation id, usually the Discord anchor message id. */
  readonly conversationId: string;
  /** Discord guild id when known. */
  readonly guildId: string | undefined;
  /** Latest Discord interaction token when known. */
  readonly interactionToken: string | undefined;

  /** Raw Discord API escape hatch. */
  request(
    path: string,
    body: JsonObject,
    options?: DiscordRequestOptions,
  ): Promise<DiscordApiResponse>;
  /** Posts to the current conversation: interaction response or followup when an interaction token and application id exist, else a channel message. Splits over-length content, returning the first. */
  post(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  /** Sends a bot-authenticated message to this Discord channel. */
  sendChannelMessage(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  /** Edits the deferred original interaction response. */
  editOriginalResponse(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  /** Creates an interaction followup message. */
  followup(message: string | DiscordMessageBody): Promise<DiscordPostedMessage>;
  /** Triggers Discord's short-lived typing indicator. Ignores any failure. */
  startTyping(): Promise<void>;
}

/** Options for {@link DiscordHandle.request}. */
export interface DiscordRequestOptions {
  /** When `true`, attaches bot-token authorization; otherwise the raw request runs unauthenticated, suiting interaction webhook endpoints. */
  readonly botAuth?: boolean;
  /** HTTP method for the raw request. Defaults to `POST`. */
  readonly method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
}

/** Concrete return type of {@link discordChannel}. */
export interface DiscordChannel extends Channel<
  DiscordChannelState,
  DiscordReceiveTarget,
  DiscordInstrumentationMetadata
> {}
/**
 * Discord channel factory for HTTP Interactions, proactive channel messages,
 * and, with `gateway`, ordinary messages forwarded from the Discord Gateway.
 */
export function discordChannel(config: DiscordChannelConfig = {}): DiscordChannel {
  const onCommand = config.onCommand ?? defaultOnCommand;
  const onAnswers =
    config.onAnswers ?? (config.onCommand === undefined ? acceptAsPresser : dropUnmappedAnswer);
  const mergedEvents: DiscordChannelInternalEvents = { ...defaultEvents, ...config.events };

  return defineChannel<
    DiscordChannelState,
    DiscordChannelContext,
    DiscordReceiveTarget,
    DiscordInstrumentationMetadata
  >({
    turnPolicy: config.turnPolicy,
    state: initialDiscordState(),
    metadata: discordInstrumentationMetadata,
    audience: ({ state }) => state.audience ?? "unknown",
    space: ({ state }) => discordConversationSpace(state),
    fetchFile: createDiscordFetchFile(config.api?.fetch),

    context(state, session) {
      return rebuildDiscordContext(state, session, config);
    },

    async deliver(
      payload,
      channel: DiscordChannelContext & { readonly session: ChannelContext["session"] },
    ) {
      const caller = payload.auth !== undefined ? payload.auth : channel.session.auth.current;
      recordDiscordUser(channel.state, caller, payload);
      const incoming = payload.state?.incomingAnswer;
      if (incoming === undefined) return;
      recordIncomingAnswer(channel.state, caller, incoming);
      await healSettledPrompts(channel, incoming);
    },

    routes: [
      POST<DiscordChannelState>(
        config.route ?? "/eve/v1/discord",
        async (req, { from, resolveSession, waitUntil }) => {
          const body = await verifyDiscordInbound(req, config.credentials);
          if (body === null) return new Response("unauthorized", { status: 401 });

          let raw: JsonObject;
          try {
            raw = parseJsonObject(JSON.parse(body) as unknown);
          } catch (error) {
            log.warn("inbound Discord body is not valid JSON", { error });
            return discordJson({ content: "invalid request", ephemeral: true });
          }

          if (raw.type === DISCORD_INTERACTION_TYPE.PING) {
            return discordJson({ type: DISCORD_INTERACTION_RESPONSE_TYPE.PONG });
          }

          const interaction = parseDiscordInteraction(raw);
          if (interaction === null) {
            return discordJson({ content: "Unsupported Discord interaction.", ephemeral: true });
          }

          return handleInteraction({
            config,
            interaction,
            onCommand,
            onAnswers,
            from,
            resolveSession,
            waitUntil,
          });
        },
      ),
      ...(config.gateway === undefined
        ? []
        : [
            createDiscordGatewayRoute({
              buildContext: (state) => ({ discord: buildDiscordHandle({ config, state }) }),
              config,
              gateway: config.gateway,
            }),
          ]),
    ],

    async receive({ message, target, ...send }, { from }) {
      const receiveTarget = target as Partial<DiscordReceiveTarget>;
      const channelId = readNonEmptyString(receiveTarget.channelId);
      if (!channelId) {
        throw new Error("discordChannel().receive requires target.channelId.");
      }
      const requestedConversationId = readNonEmptyString(receiveTarget.conversationId);
      const initialMessage = receiveTarget.initialMessage;
      if (initialMessage !== undefined && requestedConversationId !== undefined) {
        throw new Error(
          "discordChannel().receive: `conversationId` and `initialMessage` are mutually exclusive.",
        );
      }

      let conversationId = requestedConversationId ?? "";
      let hasMessageAnchor = requestedConversationId !== undefined;
      if (initialMessage !== undefined) {
        const handle = buildDiscordHandle({
          config,
          state: {
            ...initialDiscordState(),
            channelId,
          },
        });
        const posted = await handle.sendChannelMessage(initialMessage);
        conversationId = posted.id;
        hasMessageAnchor = posted.id.length > 0;
      }

      return from(
        discordContinuationToken({ channelId: channelId, conversationId: conversationId }),
      ).send(message, {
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

    events: mergedEvents,
  });
}

function rebuildDiscordContext(
  state: DiscordChannelState,
  session: ChannelContext,
  config: DiscordChannelConfig,
): DiscordChannelContext {
  return {
    discord: buildDiscordHandle({ config, session, state }),
    state,
  };
}

function buildDiscordHandle(input: {
  readonly config: DiscordChannelConfig;
  readonly session?: ChannelContext;
  readonly state: DiscordChannelState;
}): DiscordHandle {
  const api = input.config.api;
  const state = input.state;
  const credentials = mergeCredentials(input.config.credentials, state);

  function anchor(posted: DiscordPostedMessage): void {
    if (!posted.id) return;
    if (!state.hasMessageAnchor) {
      state.conversationId = posted.id;
      state.hasMessageAnchor = true;
    }
    if (state.channelId) {
      input.session?.continuation?.alias(
        discordContinuationToken({ channelId: state.channelId, conversationId: posted.id }),
      );
    }
  }

  async function sendViaChannel(
    message: string | DiscordMessageBody,
  ): Promise<DiscordPostedMessage> {
    const channelId = state.channelId ?? "";
    if (!channelId) throw new Error("discordChannel: missing channel id for outbound message.");
    const body = normalizePostInput(message);
    const posted = await sendDiscordChannelMessage({
      apiBaseUrl: api?.apiBaseUrl,
      body,
      credentials,
      fetch: api?.fetch,
      channelId,
    });
    anchor(posted);
    return posted;
  }

  async function editOriginal(message: string | DiscordMessageBody): Promise<DiscordPostedMessage> {
    const interactionToken = state.interactionToken ?? "";
    if (!interactionToken) {
      throw new Error("discordChannel: missing interaction token for original response edit.");
    }
    const body = normalizePostInput(message);
    const posted = await editDiscordOriginalResponse({
      apiBaseUrl: api?.apiBaseUrl,
      body,
      credentials,
      fetch: api?.fetch,
      interactionToken,
    });
    state.initialResponseSent = true;
    anchor(posted);
    return posted;
  }

  async function followup(message: string | DiscordMessageBody): Promise<DiscordPostedMessage> {
    const interactionToken = state.interactionToken ?? "";
    if (!interactionToken) {
      throw new Error("discordChannel: missing interaction token for followup message.");
    }
    const body = normalizePostInput(message);
    const posted = await createDiscordFollowupMessage({
      apiBaseUrl: api?.apiBaseUrl,
      body,
      credentials,
      fetch: api?.fetch,
      interactionToken,
    });
    anchor(posted);
    return posted;
  }

  async function startTyping(): Promise<void> {
    const channelId = state.channelId ?? "";
    if (!channelId) return;
    try {
      await triggerDiscordTypingIndicator({
        apiBaseUrl: api?.apiBaseUrl,
        credentials,
        fetch: api?.fetch,
        channelId,
      });
    } catch (error) {
      logError(log, "Discord typing indicator failed — swallowed", error, { channelId });
    }
  }

  return {
    applicationId: state.applicationId ?? undefined,
    channelId: state.channelId ?? "",
    conversationId: state.conversationId ?? "",
    guildId: state.guildId ?? undefined,
    interactionToken: state.interactionToken ?? undefined,
    request(path, body, options) {
      return callDiscordApi({
        apiBaseUrl: api?.apiBaseUrl,
        body,
        botToken: options?.botAuth === true ? credentials.botToken : undefined,
        fetch: api?.fetch,
        method: options?.method,
        path,
      });
    },
    async post(message) {
      const bodies = expandPostBodies(normalizePostInput(message));
      let first: DiscordPostedMessage | undefined;
      for (const body of bodies) {
        const posted = await postOne({
          body,
          editOriginal,
          followup,
          sendViaChannel,
          state,
        });
        if (first === undefined) first = posted;
      }
      return first ?? { id: "", raw: null };
    },
    editOriginalResponse: editOriginal,
    followup,
    sendChannelMessage: sendViaChannel,
    startTyping,
  };
}

async function postOne(input: {
  readonly body: DiscordMessageBody;
  readonly editOriginal: (message: DiscordMessageBody) => Promise<DiscordPostedMessage>;
  readonly followup: (message: DiscordMessageBody) => Promise<DiscordPostedMessage>;
  readonly sendViaChannel: (message: DiscordMessageBody) => Promise<DiscordPostedMessage>;
  readonly state: DiscordChannelState;
}): Promise<DiscordPostedMessage> {
  if (input.state.interactionToken && input.state.applicationId) {
    try {
      if (!input.state.initialResponseSent) {
        return await input.editOriginal(input.body);
      }
      const followupBody =
        input.state.ephemeral === true && input.body.flags === undefined
          ? { ...input.body, flags: DISCORD_EPHEMERAL_MESSAGE_FLAG }
          : input.body;
      return await input.followup(followupBody);
    } catch (error) {
      if (input.state.ephemeral === true) throw error;
      log.warn("Discord interaction-token delivery failed, falling back to channel message", {
        error,
      });
    }
  }
  return input.sendViaChannel(input.body);
}

async function handleInteraction(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordInteraction;
  readonly onCommand: NonNullable<DiscordChannelConfig["onCommand"]>;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Promise<Response> {
  if (input.interaction.type === DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT) {
    const reveal = readDiscordAuthorizationReveal(input.interaction.customId);
    if (reveal !== null) {
      return revealAuthorization({ ...input, interaction: input.interaction, reveal });
    }
  }
  if (input.interaction.type === DISCORD_INTERACTION_TYPE.APPLICATION_COMMAND) {
    return handleCommandInteraction({
      config: input.config,
      interaction: input.interaction,
      onCommand: input.onCommand,
      from: input.from,
      waitUntil: input.waitUntil,
    });
  }
  if (input.interaction.type === DISCORD_INTERACTION_TYPE.MESSAGE_COMPONENT) {
    return handleComponentInteraction({
      config: input.config,
      interaction: input.interaction,
      onAnswers: input.onAnswers,
      from: input.from,
      resolveSession: input.resolveSession,
      waitUntil: input.waitUntil,
    });
  }
  return handleModalSubmitInteraction({
    config: input.config,
    interaction: input.interaction,
    onAnswers: input.onAnswers,
    from: input.from,
    resolveSession: input.resolveSession,
    waitUntil: input.waitUntil,
  });
}

async function handleCommandInteraction(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordCommandInteraction;
  readonly onCommand: NonNullable<DiscordChannelConfig["onCommand"]>;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Promise<Response> {
  const state = stateFromInteraction(input.interaction, {
    conversationId: input.interaction.id,
    hasMessageAnchor: false,
    initialResponseSent: false,
  });
  const ctx: DiscordContext = {
    discord: buildDiscordHandle({ config: input.config, state }),
  };

  let result: DiscordCommandResult;
  try {
    result = await input.onCommand(ctx, input.interaction);
  } catch (error) {
    log.error("command handler failed", { error });
    return discordJson({ content: "The Discord command handler failed.", ephemeral: true });
  }
  if (result === null || result === undefined) {
    return discordJson({ content: "Command ignored.", ephemeral: true });
  }

  const commandState: DiscordChannelState =
    result.ephemeral === true ? { ...state, ephemeral: true } : state;
  input.waitUntil(
    dispatchCommand({
      interaction: input.interaction,
      result,
      from: input.from,
      state: commandState,
    }),
  );
  return discordDeferredJson(result.ephemeral === true);
}

function revealAuthorization(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordComponentInteraction;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly resolveSession: ChannelResolveSession;
  readonly reveal: DiscordAuthorizationReveal;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Response {
  input.waitUntil(answerRevealedAuthorization(input));
  return discordDeferredJson(true);
}

async function answerRevealedAuthorization(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordComponentInteraction;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly resolveSession: ChannelResolveSession;
  readonly reveal: DiscordAuthorizationReveal;
}): Promise<void> {
  const { interaction } = input;
  const state = stateFromInteraction(interaction, {
    conversationId: interaction.messageId,
    hasMessageAnchor: true,
    initialResponseSent: false,
  });
  const discord = buildDiscordHandle({ config: input.config, state });
  let auth: SessionAuthContext | null = null;
  try {
    const result = await input.onAnswers(
      { defaultAuth: defaultDiscordAuth(interaction), discord },
      interaction,
    );
    auth = result?.auth ?? null;
  } catch (error) {
    log.error("Discord sign-in press authorization failed", { error });
  }
  const body = await answerDiscordAuthorizationReveal({
    auth,
    resolveSession: () =>
      input.resolveSession(
        discordContinuationToken({
          channelId: interaction.channelId,
          conversationId: interaction.messageId,
        }),
      ),
    reveal: input.reveal,
  });
  try {
    await discord.editOriginalResponse(body);
  } catch (error) {
    log.error("Discord sign-in reply failed", { error });
  }
}

const DROPPED_ANSWER_NOTICE = "Response ignored.";
const ANSWER_HANDLER_ERROR_NOTICE = "Could not process your response.";
const ANSWER_UNCERTAIN_NOTICE =
  "Could not confirm whether your response was received. Check the conversation before trying again.";
const SETTLED_CHECK_WINDOW = 500;

function handleComponentInteraction(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordComponentInteraction;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Response {
  if (isDiscordFreeformComponent(input.interaction.customId)) {
    const prompt = readMessageContent(input.interaction.raw);
    return discordJsonBody(
      buildFreeformModalResponse({
        customId: input.interaction.customId,
        prompt,
      }),
    );
  }

  const answers = deriveComponentAnswers(input.interaction);
  if (answers.length > 0) {
    input.waitUntil(
      dispatchAnswers({
        config: input.config,
        onAnswers: input.onAnswers,
        conversationId: input.interaction.messageId,
        answers,
        interaction: input.interaction,
        from: input.from,
        resolveSession: input.resolveSession,
      }),
    );
    return discordDeferredJson(true);
  }
  return discordJsonBody({ type: DISCORD_INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE });
}

function handleModalSubmitInteraction(input: {
  readonly config: DiscordChannelConfig;
  readonly interaction: DiscordModalSubmitInteraction;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly resolveSession: ChannelResolveSession;
  readonly waitUntil: (task: Promise<unknown>) => void;
}): Response {
  const answers = deriveModalAnswers(input.interaction);
  if (answers.length > 0) {
    input.waitUntil(
      dispatchAnswers({
        config: input.config,
        onAnswers: input.onAnswers,
        conversationId: input.interaction.messageId ?? input.interaction.id,
        answers,
        interaction: input.interaction,
        from: input.from,
        resolveSession: input.resolveSession,
      }),
    );
    return discordDeferredJson(true);
  }
  return discordJson({ content: "Answer received.", ephemeral: true });
}

async function dispatchCommand(input: {
  readonly interaction: DiscordCommandInteraction;
  readonly result: Exclude<DiscordCommandResult, null>;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly state: DiscordChannelState;
}): Promise<void> {
  const turnMessage = discordCommandContent(
    commandInteractionMessage(input.interaction),
    input.interaction.attachments,
  );
  const contextBlock = formatDiscordContextBlock({
    applicationId: input.interaction.applicationId,
    channelId: input.interaction.channelId,
    commandName: input.interaction.commandName,
    guildId: input.interaction.guildId,
    interactionId: input.interaction.id,
    userId: input.interaction.user.id,
    username: input.interaction.user.username,
  });
  const channelContext = input.result.context ?? [];

  try {
    await input
      .from(
        discordContinuationToken({
          channelId: input.interaction.channelId,
          conversationId: input.interaction.id,
        }),
      )
      .send(turnMessage, {
        auth: input.result.auth,
        context: [contextBlock, ...channelContext],
        history: input.result.history,
        state: { ...input.state, triggeringUserId: input.interaction.user.id },
        title: input.result.title,
        ...(input.result.turnPolicy !== undefined && { turnPolicy: input.result.turnPolicy }),
      });
  } catch (error) {
    log.error("command delivery failed", { error });
  }
}

async function dispatchAnswers(input: {
  readonly config: DiscordChannelConfig;
  readonly onAnswers: NonNullable<DiscordChannelConfig["onAnswers"]>;
  readonly conversationId: string;
  readonly answers: readonly ValidatedAnswer[];
  readonly interaction: DiscordAnswerInteraction;
  readonly from: ChannelFrom<DiscordChannelState>;
  readonly resolveSession: ChannelResolveSession;
}): Promise<void> {
  const state = stateFromInteraction(input.interaction, {
    conversationId: input.conversationId,
    hasMessageAnchor: input.conversationId !== input.interaction.id,
    initialResponseSent: false,
  });
  const discord = buildDiscordHandle({ config: input.config, state });
  const credentials = mergeCredentials(input.config.credentials, state);
  let originalDeleted = false;

  const replyPrivately = async (content: string): Promise<void> => {
    try {
      if (originalDeleted) {
        await discord.followup({ content, flags: DISCORD_EPHEMERAL_MESSAGE_FLAG });
      } else {
        await discord.editOriginalResponse({ content });
      }
    } catch (error) {
      log.error("Discord private answer reply failed", { error });
    }
  };

  const dismissPrivateResponse = async (): Promise<void> => {
    try {
      await deleteDiscordOriginalResponse({
        apiBaseUrl: input.config.api?.apiBaseUrl,
        credentials,
        fetch: input.config.api?.fetch,
        interactionToken: input.interaction.token,
      });
      originalDeleted = true;
    } catch (error) {
      log.warn("Discord private answer loading dismissal failed", { error });
    }
  };

  let result: DiscordAnswerResult;
  try {
    result = await input.onAnswers(
      {
        defaultAuth: defaultDiscordAuth(input.interaction),
        discord,
      },
      input.interaction,
    );
  } catch (error) {
    log.error("input response handler failed", { error });
    if (!state.initialResponseSent) await replyPrivately(ANSWER_HANDLER_ERROR_NOTICE);
    return;
  }
  if (result === null || result === undefined) {
    if (!state.initialResponseSent) await replyPrivately(DROPPED_ANSWER_NOTICE);
    return;
  }

  const { auth } = result;
  const continuationToken = discordContinuationToken({
    channelId: input.interaction.channelId,
    conversationId: input.conversationId,
  });
  const ephemeralPrompt = isEphemeralInteractionMessage(input.interaction.raw);
  const messageId = input.interaction.messageId;
  const content = readMessageContent(input.interaction.raw);
  const existingComponents = readMessageComponents(input.interaction.raw);
  const canEditPublicPrompt =
    !ephemeralPrompt &&
    messageId !== undefined &&
    (content !== undefined || existingComponents.length > 0);
  const alreadySettled = await areAnswersSettled(
    input.resolveSession,
    continuationToken,
    input.answers,
  );
  const pendingLabel = pendingInteractionLabel(input.answers);
  let pendingPromptEdited = false;

  if (canEditPublicPrompt && !alreadySettled) {
    const components = renderPendingInteractionComponents({
      answers: input.answers,
      customId: input.interaction.customId,
      existingComponents,
    });
    try {
      await editDiscordPromptMessage(discord, messageId, {
        components,
        ...(content !== undefined && { content }),
      });
      pendingPromptEdited = true;
    } catch (error) {
      log.error("Discord pending prompt edit failed", { error });
      await replyPrivately(ANSWER_UNCERTAIN_NOTICE);
      return;
    }
    if (!state.initialResponseSent) await dismissPrivateResponse();
  } else if (ephemeralPrompt && !alreadySettled) {
    try {
      await discord.editOriginalResponse({ content: pendingLabel });
    } catch (error) {
      log.error("Discord ephemeral pending response edit failed", { error });
      return;
    }
  }

  const source = input.from(continuationToken);
  const response = await respondOrRetireInactivePrompt(
    () =>
      source.respond(input.answers, {
        auth,
        state: {
          incomingAnswer: {
            applicationId: input.interaction.applicationId,
            ephemeralPrompt,
            interactionIds: input.answers.map((answer) => answer.interactionId),
            pendingPromptEdited,
            token: input.interaction.token,
          },
          triggeringUserId: input.interaction.user.id,
        },
      }),
    {
      retirePrompt: async (label) => {
        if (ephemeralPrompt || messageId === undefined) return;
        if (content !== undefined) {
          await editDiscordResolvedPrompt(discord, { content, messageId }, label);
          return;
        }
        if (pendingPromptEdited) {
          await editDiscordPromptMessage(discord, messageId, { components: [] });
        }
      },
    },
    log,
  );

  if (response.outcome === "inactive") {
    await Promise.all([response.retirement, replyPrivately(INACTIVE_REQUEST_NOTICE)]);
    return;
  }
  if (response.outcome === "failed") {
    await replyPrivately(ANSWER_UNCERTAIN_NOTICE);
    return;
  }
  if (ephemeralPrompt && !alreadySettled) return;
  if (!originalDeleted && !state.initialResponseSent) {
    if (messageId === undefined) {
      await replyPrivately("Answer received.");
    } else {
      await dismissPrivateResponse();
    }
  }
}

async function areAnswersSettled(
  resolveSession: ChannelResolveSession,
  continuationToken: string,
  answers: readonly ValidatedAnswer[],
): Promise<boolean> {
  if (answers.length === 0) return false;
  let session;
  try {
    session = await resolveSession(continuationToken);
  } catch (error) {
    log.warn("Discord session lookup before pending edit failed", { error });
    return false;
  }
  if (session === undefined) return false;
  const ids = new Set(answers.map((answer) => answer.interactionId));
  const settled = new Set<string>();
  try {
    for await (const event of session.stream({
      follow: false,
      startIndex: -SETTLED_CHECK_WINDOW,
    })) {
      if (event.type === "interaction.settled" && ids.has(event.data.interactionId)) {
        settled.add(event.data.interactionId);
        if (settled.size === ids.size) return true;
      }
    }
  } catch (error) {
    log.warn("Discord session stream read before pending edit failed", { error });
    return false;
  }
  return false;
}

function recordIncomingAnswer(
  state: DiscordChannelState,
  caller: SessionAuthContext | null,
  incoming: DiscordIncomingAnswer,
): void {
  const next = { ...state.answerInteractions };
  let updated = false;
  for (const interactionId of incoming.interactionIds) {
    if (state.hitlPrompts?.[interactionId] === undefined) continue;
    next[answerInteractionKey(interactionId, caller?.principalId)] = {
      applicationId: incoming.applicationId,
      ephemeralPrompt: incoming.ephemeralPrompt,
      token: incoming.token,
    };
    updated = true;
  }
  if (updated) state.answerInteractions = next;
  if (state.ephemeral === true) {
    state.applicationId = incoming.applicationId;
    state.initialResponseSent = true;
    state.interactionToken = incoming.token;
  }
}

async function healSettledPrompts(
  channel: DiscordChannelContext,
  incoming: DiscordIncomingAnswer,
): Promise<void> {
  let cleanedEphemeral = false;
  for (const interactionId of incoming.interactionIds) {
    const settled = channel.state.settledHitlPrompts?.[interactionId];
    if (settled === undefined) continue;
    if (settled.ephemeral === true) {
      if (!incoming.ephemeralPrompt || cleanedEphemeral) continue;
      cleanedEphemeral = true;
      try {
        await deleteDiscordWebhookOriginal(channel.discord, {
          applicationId: incoming.applicationId,
          token: incoming.token,
        });
      } catch (error) {
        log.warn("Discord settled ephemeral response cleanup failed", {
          error,
          requestId: interactionId,
        });
      }
      continue;
    }
    if (!incoming.pendingPromptEdited) continue;
    try {
      await editDiscordResolvedPrompt(channel.discord, settled, settled.label);
    } catch (error) {
      log.warn("Discord settled prompt re-apply failed", { error, requestId: interactionId });
    }
  }
}

function acceptAsPresser(ctx: DiscordAnswerContext): DiscordAnswerResult {
  return { auth: ctx.defaultAuth };
}

function dropUnmappedAnswer(): null {
  log.warn(
    "dropped a Discord input response: onCommand is customized but onAnswers is not; set onAnswers to accept button presses and modal submissions",
  );
  return null;
}

function stateFromInteraction(
  interaction: DiscordInteraction,
  options: {
    readonly conversationId: string;
    readonly hasMessageAnchor: boolean;
    readonly initialResponseSent: boolean;
  },
): DiscordChannelState {
  return {
    audience: discordAudience(interaction.channelType),
    applicationId: interaction.applicationId,
    ...(interaction.channelType !== undefined && { channelType: interaction.channelType }),
    channelId: interaction.channelId,
    conversationId: options.conversationId,
    guildId: interaction.guildId ?? null,
    hasMessageAnchor: options.hasMessageAnchor,
    initialResponseSent: options.initialResponseSent,
    interactionToken: interaction.token,
  };
}

function recordDiscordUser(
  state: DiscordChannelState,
  caller: SessionAuthContext | null,
  payload: ChannelDelivery<DiscordChannelState>,
): void {
  const userId = payload.state?.triggeringUserId;
  if (caller === null || typeof userId !== "string") return;
  if (state.usersByPrincipal?.[caller.principalId] === userId) return;
  state.usersByPrincipal = { ...state.usersByPrincipal, [caller.principalId]: userId };
}

function initialDiscordState(): DiscordChannelState {
  return {
    applicationId: null,
    channelId: null,
    conversationId: null,
    guildId: null,
    hasMessageAnchor: false,
    initialResponseSent: false,
    interactionToken: null,
  };
}

function mergeCredentials(
  credentials: DiscordChannelCredentials | undefined,
  state: DiscordChannelState,
): DiscordChannelCredentials {
  const merged: DiscordChannelCredentials = {
    applicationId: state.applicationId ?? credentials?.applicationId,
    botToken: credentials?.botToken ?? (() => resolveDiscordBotToken()),
    publicKey: credentials?.publicKey,
    webhookVerifier: credentials?.webhookVerifier,
  };
  return merged;
}

function normalizePostInput(message: string | DiscordMessageBody): DiscordMessageBody {
  if (typeof message === "string") return { content: message };
  return message;
}

function expandPostBodies(body: DiscordMessageBody): readonly DiscordMessageBody[] {
  if (typeof body.content !== "string") return [body];
  const chunks = splitDiscordMessageContent(body.content);
  return chunks.map((content, index) => {
    if (index === 0) {
      return { ...body, content };
    }
    return {
      allowed_mentions: body.allowed_mentions,
      content,
    };
  });
}
